import * as fs from 'fs';
import * as path from 'path';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { AppSecretStore, MessageStore, MessagingError, MessagingSession, type MessagingSessionEvent } from '@plusplusoneplusplus/coc-native';
import { usesSystemSecretStore } from '../accounts/github-tokens';
import { APIError } from '../errors';
import type { NotifySettings } from '../rpc/messaging-requests';
import { atomicWriteJson } from '../shared/fs-utils';

export type SlackChatsState = 'not-configured' | 'signed-out' | 'connecting' | 'ready';
/** What a messages subscription receives: the session's live events plus this runtime's state. */
export type SlackChatsEvent = Exclude<MessagingSessionEvent, { kind: 'status' }> | { kind: 'state'; state: SlackChatsState };

export interface SlackAccount {
    userId: string;
    displayName: string;
    workspaceId: string;
    workspaceName: string;
}

interface SlackSettings extends NotifySettings {
    /** Set while an account is connected; its tokens are in the secret store. */
    account?: SlackAccount;
    muted: string[];
}

/** What the Settings page shows; never a token. */
export interface SlackConnectionStatus {
    status: SlackChatsState;
    workspaceName: string | null;
    displayName: string | null;
    error: string | null;
}

export interface SlackChatsRuntimeOptions {
    dataDir: string;
    /** Another address of Slack's Web API: a mock, in tests. */
    baseUrl?: string;
    /** First delay before a failed start is tried again; doubles up to five minutes. */
    retryDelayMs?: number;
}

const SECRET_ID = 'slack';
const MAX_RETRY_MS = 5 * 60_000;

/**
 * The connected Slack account for the Messages view: its tokens in the
 * secret store, one live session with its own message store, and the user's
 * mutes and notification choices. Does nothing until an account is connected.
 * Tokens and message text are never logged.
 */
export class SlackChatsRuntime {
    private settings: SlackSettings;
    private state: SlackChatsState;
    private lastError?: string;
    private session?: MessagingSession;
    private store?: MessageStore;
    private secretStore?: AppSecretStore;
    private retryTimer?: ReturnType<typeof setTimeout>;
    private retryDelay: number;
    private disposed = false;
    /** The connect, disconnect or start that runs now; the next one waits for it. */
    private work: Promise<unknown> = Promise.resolve();
    private readonly subscribers = new Set<(event: SlackChatsEvent) => void>();

    constructor(private readonly options: SlackChatsRuntimeOptions) {
        this.settings = this.readSettings();
        this.state = this.settings.account ? 'connecting' : 'not-configured';
        this.retryDelay = options.retryDelayMs ?? 5_000;
        if (this.settings.account) {void this.start();}
    }

    get status(): { state: SlackChatsState; account?: SlackAccount; error?: string; settings: NotifySettings } {
        const { account, groups, doNotDisturb } = this.settings;
        return { state: this.state, account, error: this.lastError, settings: { groups, doNotDisturb } };
    }

    get totalUnread(): number {
        return this.session?.totalUnread ?? 0;
    }

    /** The live session; fails while there is none. */
    get chats(): MessagingSession {
        if (!this.session) {
            throw new APIError(this.settings.account ? 503 : 409, this.lastError ?? (this.settings.account ? 'Connecting to Slack' : 'Slack is not connected'));
        }
        return this.session;
    }

    isMuted(conversationId: string): boolean {
        return this.settings.muted.includes(conversationId);
    }

    setMuted(conversationId: string, muted: boolean): void {
        const others = this.settings.muted.filter(id => id !== conversationId);
        this.saveSettings({ ...this.settings, muted: muted ? [...others, conversationId] : others });
        this.session?.setMuted(conversationId, muted);
    }

    setNotify({ groups, doNotDisturb }: NotifySettings): void {
        this.saveSettings({ ...this.settings, groups, doNotDisturb });
        this.session?.setNotifyPolicy(this.policy());
    }

    subscribe(listener: (event: SlackChatsEvent) => void): () => void {
        this.subscribers.add(listener);
        return () => { this.subscribers.delete(listener); };
    }

    getStatus(): SlackConnectionStatus {
        const { account } = this.settings;
        return {
            status: this.state, error: this.lastError ?? null,
            workspaceName: account?.workspaceName ?? null, displayName: account?.displayName ?? null,
        };
    }

    /** `{ token, appToken }` connects an account; `{ enabled: false }` disconnects it. */
    async updateConfig(config: Record<string, unknown>): Promise<SlackConnectionStatus> {
        const { token, appToken, enabled, ...rest } = config;
        const unknown = Object.keys(rest).length > 0;
        if (!unknown && enabled === false && token === undefined && appToken === undefined) {
            await this.disconnect();
        } else if (!unknown && enabled === undefined && typeof token === 'string' && typeof appToken === 'string') {
            await this.connect(token.trim(), appToken.trim());
        } else {
            throw new APIError(400, 'Provide a user token and an app-level token');
        }
        return this.getStatus();
    }

    /** Tries a saved account again now. */
    async reconnect(): Promise<{ status: SlackConnectionStatus }> {
        if (!this.settings.account) {throw new APIError(409, 'Slack is not connected');}
        await this.start();
        return { status: this.getStatus() };
    }

    dispose(): void {
        this.disposed = true;
        clearTimeout(this.retryTimer);
        this.subscribers.clear();
        this.close();
    }

    /** Checks new tokens with Slack, then keeps them. The account stays as it was when they are refused. */
    private connect(token: string, appToken: string): Promise<void> {
        if (!/^xoxp-\S+$/.test(token)) {throw new APIError(400, 'The user token starts with xoxp-');}
        if (!/^xapp-\S+$/.test(appToken)) {throw new APIError(400, 'The app-level token starts with xapp-');}
        return this.exclusive(async () => {
            const session = await this.openSession(token, appToken).catch(error => { throw new APIError(...connectFailure(error)); });
            const { userId, displayName, workspaceId, workspaceName } = session.account;
            const account = { userId, displayName: displayName ?? '', workspaceId: workspaceId ?? '', workspaceName: workspaceName ?? '' };
            const current = this.settings.account;
            try {
                if (current && (current.userId !== userId || current.workspaceId !== account.workspaceId)) {
                    throw new APIError(409, `Disconnect ${current.workspaceName || 'the current workspace'} first`);
                }
                await this.secrets().save(SECRET_ID, JSON.stringify({ token, appToken }));
                this.saveSettings({ ...this.settings, account });
            } catch (error) {
                session.close();
                if (error instanceof APIError) {throw error;}
                getLogger().warn(LogCategory.AI, `[Slack] could not save the sign-in (${codeOf(error)})`);
                throw new APIError(500, 'Could not save the Slack sign-in on this server');
            }
            this.adopt(session);
        });
    }

    /** Deletes the tokens, the saved messages and the mutes. */
    private disconnect(): Promise<void> {
        return this.exclusive(async () => {
            clearTimeout(this.retryTimer);
            // The tokens first: when they can't be deleted, the account still shows.
            await this.secrets().delete(SECRET_ID).catch(error => {
                getLogger().warn(LogCategory.AI, `[Slack] could not delete the sign-in (${codeOf(error)})`);
                throw new APIError(500, 'Could not delete the Slack sign-in from this server');
            });
            this.close();
            this.saveSettings({ groups: this.settings.groups, doNotDisturb: this.settings.doNotDisturb, muted: [] });
            this.setState('not-configured');
            // Windows refuses while a read that was still running holds the files.
            await fs.promises.rm(this.storeDirectory(), { recursive: true, force: true, maxRetries: 10 }).catch(error => {
                getLogger().warn(LogCategory.AI, `[Slack] could not delete the saved messages (${codeOf(error)})`);
                throw new APIError(500, 'Slack is disconnected, but its saved messages could not be deleted from this server');
            });
        });
    }

    /** Connects the saved account; tries again later while Slack can't be reached. */
    private start(): Promise<void> {
        return this.exclusive(async () => {
            clearTimeout(this.retryTimer);
            if (this.disposed || this.session && this.state === 'ready') {return;}
            try {
                const saved = await this.secrets().read(SECRET_ID);
                if (!saved) {return this.setState('signed-out', 'The Slack sign-in is missing on this server. Connect again.');}
                const { token, appToken } = JSON.parse(saved) as { token: string; appToken: string };
                const session = await this.openSession(token, appToken);
                this.adopt(session);
            } catch (error) {
                const [status, message] = connectFailure(error);
                getLogger().warn(LogCategory.AI, `[Slack] could not connect (${codeOf(error)})`);
                if (status === 400) {return this.setState('signed-out', message);}
                this.setState('connecting', message);
                if (this.disposed) {return;}
                this.retryTimer = setTimeout(() => void this.start(), this.retryDelay);
                this.retryTimer.unref?.();
                this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_MS);
            }
        });
    }

    private openSession(token: string, appToken: string): Promise<MessagingSession> {
        this.store ??= new MessageStore({ directory: this.storeDirectory() });
        const session: Promise<MessagingSession> = MessagingSession.connectSlack(this.store, {
            token, appToken, baseUrl: this.options.baseUrl, notify: this.policy(), muted: this.settings.muted,
        }, event => void session.then(s => { if (s === this.session) {this.onEvent(event);} }, () => undefined));
        return session;
    }

    private adopt(session: MessagingSession): void {
        if (this.disposed) {
            session.close();
            return this.close();
        }
        this.session?.close();
        this.session = session;
        this.retryDelay = this.options.retryDelayMs ?? 5_000;
        if (session.state.signedOut) {this.signedOut();} else {this.setState('ready');}
    }

    private onEvent(event: MessagingSessionEvent): void {
        if (event.kind !== 'status') {return this.emit(event);}
        if (event.state.signedOut) {this.signedOut();}
    }

    private signedOut(): void {
        this.setState('signed-out', 'Slack no longer accepts this sign-in. Connect again in Admin > Slack.');
    }

    private close(): void {
        this.session?.close();
        this.session = undefined;
        this.store?.close();
        this.store = undefined;
    }

    private setState(state: SlackChatsState, error?: string): void {
        this.lastError = error;
        if (state === this.state) {return;}
        this.state = state;
        this.emit({ kind: 'state', state });
    }

    private emit(event: SlackChatsEvent): void {
        for (const listener of [...this.subscribers]) {
            try { listener(event); } catch { /* one subscriber never stops the others */ }
        }
    }

    private exclusive<T>(work: () => Promise<T>): Promise<T> {
        const next = this.work.then(work);
        this.work = next.catch(() => undefined);
        return next;
    }

    /** Channels notify only for mentions and replies, however group chats do. */
    private policy() {
        const { groups, doNotDisturb } = this.settings;
        return { groups, channels: groups === 'off' ? 'off' : 'mentionsAndReplies', doNotDisturb };
    }

    private secrets(): AppSecretStore {
        if (!this.secretStore) {
            const root = path.resolve(this.options.dataDir);
            const coordinationDirectory = path.join(root, 'messaging', 'locks');
            fs.mkdirSync(coordinationDirectory, { recursive: true, mode: 0o700 });
            this.secretStore = new AppSecretStore({
                namespace: root, file: path.join(root, 'messaging-secrets.json'), coordinationDirectory, osStore: usesSystemSecretStore(),
            });
        }
        return this.secretStore;
    }

    private storeDirectory(): string {
        return path.join(this.options.dataDir, 'messaging', 'slack-store');
    }

    private settingsPath(): string {
        return path.join(this.options.dataDir, 'messaging', 'slack.json');
    }

    private readSettings(): SlackSettings {
        let saved: Partial<SlackSettings> = {};
        try { saved = JSON.parse(fs.readFileSync(this.settingsPath(), 'utf8')) as Partial<SlackSettings>; } catch { /* none yet */ }
        return {
            account: saved.account?.userId && saved.account.workspaceId ? saved.account : undefined,
            groups: saved.groups === 'all' || saved.groups === 'off' ? saved.groups : 'mentionsAndReplies',
            doNotDisturb: saved.doNotDisturb === true,
            muted: Array.isArray(saved.muted) ? saved.muted.filter(id => typeof id === 'string') : [],
        };
    }

    private saveSettings(settings: SlackSettings): void {
        atomicWriteJson(this.settingsPath(), settings);
        this.settings = settings;
    }
}

function codeOf(error: unknown): string {
    return (error as { code?: string } | undefined)?.code ?? 'unknown';
}

/** Why a sign-in failed: status 400 when Slack refused the tokens. */
function connectFailure(error: unknown): [status: number, message: string] {
    const code = error instanceof MessagingError ? error.code : undefined;
    if (code === 'Authentication' || code === 'Permission' || code === 'Invalid' || code === 'Configuration') {
        return [400, 'Slack refused these tokens. Copy both again from your Slack app.'];
    }
    return [503, code === 'Storage' ? 'Could not open the saved Slack messages on this server' : 'Could not reach Slack'];
}
