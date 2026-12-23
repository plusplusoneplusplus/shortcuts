import * as fs from 'fs';
import * as path from 'path';
import { CHAT_NETWORKS } from '@plusplusoneplusplus/coc-api';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { AppSecretStore, MessageStore, MessagingError, MessagingSession, type MessagingSessionEvent } from '@plusplusoneplusplus/coc-native';
import { usesSystemSecretStore } from '../accounts/github-tokens';
import { APIError } from '../errors';
import type { NotifySettings } from '../rpc/messaging-requests';
import { atomicWriteJson } from '../shared/fs-utils';
import type { AccountNetworkRules, AccountSignIn, SignInQuestion } from './chat-networks';

export type AccountChatsState = 'not-configured' | 'signed-out' | 'connecting' | 'ready';
/** What a messages subscription receives: the session's live events plus this runtime's state. */
export type AccountChatsEvent = Exclude<MessagingSessionEvent, { kind: 'status' }> | { kind: 'state'; state: AccountChatsState };

export interface ConnectedAccount {
    userId: string;
    displayName: string;
    /** Empty on a network without workspaces. */
    workspaceId: string;
    workspaceName: string;
}

interface AccountSettings extends NotifySettings {
    /** Set while an account is connected; its secret is in the secret store. */
    account?: ConnectedAccount;
    /** Muted, or not, in CoC whatever the network has. */
    muted: string[];
    unmuted: string[];
}

/** What the Admin page shows; never a secret. */
export interface AccountConnectionStatus {
    status: AccountChatsState;
    workspaceName: string | null;
    displayName: string | null;
    error: string | null;
    /** What a sign-in under way waits for. */
    question: SignInQuestion | null;
}

export interface AccountChatsRuntimeOptions {
    dataDir: string;
    network: AccountNetworkRules;
    /** First delay before a failed start is tried again; doubles up to five minutes. */
    retryDelayMs?: number;
}

const MAX_RETRY_MS = 5 * 60_000;
/** A sign-in the person walked away from ends after this long. */
const SIGN_IN_MS = 10 * 60_000;

/**
 * The connected account of one network for the Messages view: its secret in the
 * system's secret store, one live session with its own message store, and the user's
 * mutes and notification choices. Does nothing until an account is connected.
 * Secrets and message text are never logged.
 */
export class AccountChatsRuntime {
    private settings: AccountSettings;
    private state: AccountChatsState;
    private lastError?: string;
    private session?: MessagingSession;
    private store?: MessageStore;
    private secretStore?: AppSecretStore;
    private retryTimer?: ReturnType<typeof setTimeout>;
    private retryDelay: number;
    private disposed = false;
    private signIn?: { flow: AccountSignIn; question: SignInQuestion; timer: ReturnType<typeof setTimeout> };
    /** The connect, disconnect or start that runs now; the next one waits for it. */
    private work: Promise<unknown> = Promise.resolve();
    private readonly subscribers = new Set<(event: AccountChatsEvent) => void>();

    readonly network: AccountNetworkRules;
    /** As people know the network. */
    readonly name: string;

    constructor(private readonly options: AccountChatsRuntimeOptions) {
        this.network = options.network;
        this.name = CHAT_NETWORKS[this.network.id].name;
        this.settings = this.readSettings();
        this.state = this.settings.account ? 'connecting' : 'not-configured';
        this.retryDelay = options.retryDelayMs ?? 5_000;
        if (this.settings.account) {void this.start();}
    }

    get status(): { state: AccountChatsState; account?: ConnectedAccount; error?: string; settings: NotifySettings } {
        const { account, groups, doNotDisturb } = this.settings;
        return { state: this.state, account, error: this.lastError, settings: { groups, doNotDisturb } };
    }

    get totalUnread(): number {
        return this.session?.totalUnread ?? 0;
    }

    /** The live session; fails while there is none. */
    get chats(): MessagingSession {
        if (!this.session) {
            throw new APIError(this.settings.account ? 503 : 409, this.lastError ?? (this.settings.account ? `Connecting to ${this.name}` : `${this.name} is not connected`));
        }
        return this.session;
    }

    setMuted(conversationId: string, muted: boolean): void {
        const listed = (ids: string[], add: boolean) => [...ids.filter(id => id !== conversationId), ...(add ? [conversationId] : [])];
        this.saveSettings({ ...this.settings, muted: listed(this.settings.muted, muted), unmuted: listed(this.settings.unmuted, !muted) });
        this.session?.setMuted(conversationId, muted);
    }

    setNotify({ groups, doNotDisturb }: NotifySettings): void {
        this.saveSettings({ ...this.settings, groups, doNotDisturb });
        this.session?.setNotifyPolicy(this.policy());
    }

    subscribe(listener: (event: AccountChatsEvent) => void): () => void {
        this.subscribers.add(listener);
        return () => { this.subscribers.delete(listener); };
    }

    getStatus(): AccountConnectionStatus {
        const { account } = this.settings;
        return {
            status: this.state, error: this.lastError ?? null, question: this.signIn?.question ?? null,
            workspaceName: account?.workspaceName ?? null, displayName: account?.displayName ?? null,
        };
    }

    /**
     * `{ enabled: false }` disconnects, `{ cancel: true }` gives up a sign-in,
     * and anything else answers the network's next sign-in question.
     */
    async updateConfig(config: Record<string, unknown>): Promise<AccountConnectionStatus> {
        const only = Object.keys(config).length === 1;
        if (only && config.enabled === false) {
            await this.disconnect();
        } else if (only && config.cancel === true) {
            await this.exclusive(async () => this.endSignIn());
        } else if (Object.values(config).every(value => typeof value === 'string')) {
            await this.continueSignIn(config as Record<string, string>);
        } else {
            throw new APIError(400, 'Not a sign-in answer');
        }
        return this.getStatus();
    }

    /** Tries a saved account again now. */
    async reconnect(): Promise<{ status: AccountConnectionStatus }> {
        if (!this.settings.account) {throw new APIError(409, `${this.name} is not connected`);}
        await this.start();
        return { status: this.getStatus() };
    }

    dispose(): void {
        this.disposed = true;
        clearTimeout(this.retryTimer);
        this.endSignIn();
        this.subscribers.clear();
        this.close();
    }

    /** Hands the person's answer to the sign-in, and connects the account once it is finished. */
    private continueSignIn(fields: Record<string, string>): Promise<void> {
        return this.exclusive(async () => {
            const flow = this.signIn?.flow ?? this.network.signIn();
            const answer = await flow.next(fields).catch(error => {
                // A failed first step leaves nothing to go on with.
                if (!this.signIn) {flow.close();}
                throw error instanceof APIError ? error : new APIError(...this.connectFailure(error));
            });
            this.endSignIn(flow);
            if ('secret' in answer) {
                flow.close();
                return this.connect(answer.secret);
            }
            const timer = setTimeout(() => this.endSignIn(), SIGN_IN_MS);
            timer.unref?.();
            this.signIn = { flow, question: answer, timer };
        });
    }

    /** Forgets the sign-in under way, and closes it unless it goes on as `kept`. */
    private endSignIn(kept?: AccountSignIn): void {
        if (!this.signIn) {return;}
        clearTimeout(this.signIn.timer);
        if (this.signIn.flow !== kept) {this.signIn.flow.close();}
        this.signIn = undefined;
    }

    /** Checks a new secret with the network, then keeps it. The account stays as it was when it is refused. */
    private async connect(secret: string): Promise<void> {
        const session = await this.openSession(secret).catch(error => { throw new APIError(...this.connectFailure(error)); });
        const { userId, displayName, workspaceId, workspaceName } = session.account;
        const account = { userId, displayName: displayName ?? '', workspaceId: workspaceId ?? '', workspaceName: workspaceName ?? '' };
        const current = this.settings.account;
        try {
            if (current && (current.userId !== userId || current.workspaceId !== account.workspaceId)) {
                throw new APIError(409, `Disconnect ${current.workspaceName || current.displayName || 'the current account'} first`);
            }
            await this.secrets().save(this.network.id, secret);
            this.saveSettings({ ...this.settings, account });
        } catch (error) {
            await this.signOut(session);
            session.close();
            if (error instanceof APIError) {throw error;}
            this.warn('could not save the sign-in', error);
            throw new APIError(500, `Could not save the ${this.name} sign-in on this server`);
        }
        this.adopt(session);
    }

    /** Takes CoC off the network's list of sign-ins. Whether it is off now. */
    private async signOut(session?: MessagingSession): Promise<boolean> {
        if (!this.network.signsOut || this.state === 'signed-out' && session === this.session) {return true;}
        if (!session) {return false;}
        return session.signOut().then(() => true, error => {
            this.warn('could not sign out', error);
            return codeOf(error) === 'Authentication';
        });
    }

    /** Ends the sign-in and deletes the secret, the saved messages and the mutes. */
    private disconnect(): Promise<void> {
        return this.exclusive(async () => {
            clearTimeout(this.retryTimer);
            this.endSignIn();
            const signedOut = !this.settings.account || await this.signOut(this.session);
            // The secret first: when it can't be deleted, the account still shows.
            await this.secrets().delete(this.network.id).catch(error => {
                this.warn('could not delete the sign-in', error);
                throw new APIError(500, `Could not delete the ${this.name} sign-in from this server`);
            });
            this.close();
            this.saveSettings({ groups: this.settings.groups, doNotDisturb: this.settings.doNotDisturb, muted: [], unmuted: [] });
            this.setState('not-configured');
            // Windows refuses while a read that was still running holds the files.
            await fs.promises.rm(this.storeDirectory(), { recursive: true, force: true, maxRetries: 10 }).catch(error => {
                this.warn('could not delete the saved messages', error);
                throw new APIError(500, `${this.name} is disconnected, but its saved messages could not be deleted from this server`);
            });
            if (!signedOut) {
                throw new APIError(503, `${this.name} is disconnected here, but could not be told. End the CoC session in ${this.name}'s list of devices.`);
            }
        });
    }

    /** Connects the saved account; tries again later while the network can't be reached. */
    private start(): Promise<void> {
        return this.exclusive(async () => {
            clearTimeout(this.retryTimer);
            if (this.disposed || this.session && this.state === 'ready') {return;}
            try {
                const secret = await this.secrets().read(this.network.id);
                if (!secret) {return this.setState('signed-out', `The ${this.name} sign-in is missing on this server. Connect again.`);}
                this.adopt(await this.openSession(secret));
            } catch (error) {
                const [status, message] = this.connectFailure(error);
                this.warn('could not connect', error);
                if (status === 400) {return this.setState('signed-out', message);}
                this.setState('connecting', message);
                if (this.disposed) {return;}
                this.retryTimer = setTimeout(() => void this.start(), this.retryDelay);
                this.retryTimer.unref?.();
                this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_MS);
            }
        });
    }

    private openSession(secret: string): Promise<MessagingSession> {
        this.store ??= new MessageStore({ directory: this.storeDirectory() });
        const { muted, unmuted } = this.settings;
        const session: Promise<MessagingSession> = this.network.connect(this.store, secret, { notify: this.policy(), muted, unmuted },
            event => void session.then(s => { if (s === this.session) {this.onEvent(event);} }, () => undefined));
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
        this.setState('signed-out', `${this.name} no longer accepts this sign-in. Connect again in Admin > ${this.name}.`);
    }

    private close(): void {
        this.session?.close();
        this.session = undefined;
        this.store?.close();
        this.store = undefined;
    }

    private setState(state: AccountChatsState, error?: string): void {
        this.lastError = error;
        if (state === this.state) {return;}
        this.state = state;
        this.emit({ kind: 'state', state });
    }

    private emit(event: AccountChatsEvent): void {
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
        return path.join(this.options.dataDir, 'messaging', `${this.network.id}-store`);
    }

    private settingsPath(): string {
        return path.join(this.options.dataDir, 'messaging', `${this.network.id}.json`);
    }

    private readSettings(): AccountSettings {
        let saved: Partial<AccountSettings> = {};
        const ids = (value: unknown) => Array.isArray(value) ? value.filter(id => typeof id === 'string') : [];
        try { saved = JSON.parse(fs.readFileSync(this.settingsPath(), 'utf8')) as Partial<AccountSettings>; } catch { /* none yet */ }
        return {
            account: saved.account?.userId ? saved.account : undefined,
            groups: saved.groups === 'all' || saved.groups === 'off' ? saved.groups : 'mentionsAndReplies',
            doNotDisturb: saved.doNotDisturb === true,
            muted: ids(saved.muted), unmuted: ids(saved.unmuted),
        };
    }

    private saveSettings(settings: AccountSettings): void {
        atomicWriteJson(this.settingsPath(), settings);
        this.settings = settings;
    }

    private warn(what: string, error: unknown): void {
        getLogger().warn(LogCategory.AI, `[${this.name}] ${what} (${codeOf(error)})`);
    }

    /** Why connecting failed: status 400 when the network refused the secret. */
    private connectFailure(error: unknown): [status: number, message: string] {
        const code = error instanceof MessagingError ? error.code : undefined;
        if (code === 'Authentication' || code === 'Permission' || code === 'Invalid' || code === 'Configuration') {return [400, this.network.refused];}
        return [503, code === 'Storage' ? `Could not open the saved ${this.name} messages on this server` : `Could not reach ${this.name}`];
    }
}

function codeOf(error: unknown): string {
    return (error as { code?: string } | undefined)?.code ?? 'unknown';
}
