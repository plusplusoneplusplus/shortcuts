import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import {
    Ic3ChatClient, TeamsOperationError, type Ic3DirectMessageOptions,
} from '@plusplusoneplusplus/coc-connector/teams';
import type { TeamsIc3Cursor, TeamsIc3LiveEvent, TeamsIc3NotifyPolicy } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { TeamsMessagingManager } from './teams-messaging-manager';
import { createCache, type CacheHandle } from '../cache';

/** The slice of {@link Ic3ChatClient} the runtime uses; tests inject a fake. */
export type TeamsChatClient = Pick<Ic3ChatClient,
    'account' | 'listChats' | 'readMessages' | 'send' | 'edit' | 'delete' | 'react' | 'unreact' | 'typing'
    | 'markRead' | 'watch' | 'unwatch' | 'isWatching' | 'setNotifyPolicy' | 'setChatMuted' | 'chatViewed' | 'dispose'>;

export type TeamsChatsState = 'not-configured' | 'signed-out' | 'ready';

/** What a WatchMessages subscriber receives: live Teams events plus status changes. */
export type TeamsChatsEvent = TeamsIc3LiveEvent | { kind: 'status'; state: TeamsChatsState };

export interface TeamsChatsSettings {
    /** Group chat alerts: `all`, `mentionsAndReplies` (default) or `off`. */
    groups: 'all' | 'mentionsAndReplies' | 'off';
    doNotDisturb: boolean;
    muted: string[];
}

export interface TeamsChatsRuntimeOptions {
    teams: Pick<TeamsMessagingManager, 'getIc3Region' | 'onIc3RegionChange'>;
    dataDir: string;
    createClient?: (options: Ic3DirectMessageOptions) => TeamsChatClient;
    /** First retry delay after a live watch stops on its own; doubles up to a minute. */
    retryDelayMs?: number;
}

const MAX_RETRY_MS = 60_000;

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

    constructor(private readonly options: TeamsChatsRuntimeOptions) {
        this.retryDelay = options.retryDelayMs ?? 5_000;
        this.settings = this.loadSettings();
        this.configure();
        this.unsubscribeRegion = options.teams.onIc3RegionChange(() => this.configure());
    }

    get status(): { state: TeamsChatsState; account?: { userId: string; displayName?: string }; error?: string; settings: TeamsChatsSettings } {
        return { state: this.state, account: this.account, error: this.lastError, settings: { ...this.settings, muted: [...this.settings.muted] } };
    }

    /** Signs in when needed, so `status` reports the account or the failure. */
    async refreshStatus(signal?: AbortSignal): Promise<void> {
        if (!this.client) {return;}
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
            this.generation++;
            this.client?.unwatch();
        };
    }

    dispose(): void {
        this.disposed = true;
        this.unsubscribeRegion();
        clearTimeout(this.retryTimer);
        this.generation++;
        this.subscribers.clear();
        this.client?.dispose();
        this.client = undefined;
        this.cursors.dispose();
    }

    private configure(): void {
        if (this.disposed) {return;}
        const region = this.options.teams.getIc3Region();
        clearTimeout(this.retryTimer);
        this.generation++;
        this.client?.dispose();
        this.cursors.clear();
        this.account = undefined;
        this.lastError = undefined;
        this.client = region ? (this.options.createClient ?? (options => new Ic3ChatClient(options)))({ region }) : undefined;
        if (!region) {this.lastError = 'Set the Teams IC3 region in Admin > Messaging to see your chats.';}
        this.setState(region ? 'ready' : 'not-configured', true);
        if (this.client && this.subscribers.size > 0) {this.startWatch();}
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
            await c.watch(this.nativePolicy(), event => {
                if (!current()) {return;}
                if (event.kind === 'stopped') {
                    getLogger().info(LogCategory.AI, `[Teams chats] live watch stopped: ${event.reason}`);
                    this.emit({ kind: 'reconcile', reason: 'restarting' });
                    this.scheduleRetry(generation);
                    return;
                }
                this.retryDelay = this.options.retryDelayMs ?? 5_000;
                this.emit(event);
            });
            if (!current()) {return;}
            for (const chatId of this.settings.muted) {c.setChatMuted(chatId, true);}
        }).catch(error => {
            if (!current()) {return;}
            const code = error instanceof TeamsOperationError ? error.code : 'unknown';
            getLogger().warn(LogCategory.AI, `[Teams chats] live watch failed to start (${code})`);
            this.scheduleRetry(generation);
        });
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
