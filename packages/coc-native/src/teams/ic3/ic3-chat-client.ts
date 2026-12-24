import type {
    MessageStore, StoreAccount, TeamsIc3SyncReport, TeamsIc3Account, TeamsIc3Chat, TeamsIc3Cursor, TeamsIc3LiveEvent, TeamsIc3Message, TeamsIc3NotifyPolicy, TeamsIc3Page,
    TeamsIc3Request, TeamsIc3Result, TeamsIc3Session,
} from '../../sdks';
import { ic3RequestWrites } from '../../teams-ic3-policy';
import { Ic3CredentialStore } from './ic3-credential';
import type { Ic3DirectMessageOptions } from './ic3-direct-message-config';
import { TeamsOperationError } from '../operations';

type SendRequest = Extract<TeamsIc3Request, { kind: 'sendMessage' }>;
export type Ic3ChatMention = NonNullable<SendRequest['mentions']>[number];
export type Ic3ChatQuote = NonNullable<SendRequest['quote']>;
export type Ic3ChatImage = NonNullable<SendRequest['images']>[number];
/** Mentions link the first `@displayName` in the text, or go in front of it. */
export type Ic3ChatContent = { text: string; html?: boolean; mentions?: Ic3ChatMention[] };
/** What a chat message can carry besides text: a quoted message and inline images. */
export type Ic3ChatExtras = { quote?: Ic3ChatQuote; images?: Ic3ChatImage[] };

/** Sends with images upload them first: allow more time. */
const IMAGE_TIMEOUT_MS = 180_000;

/**
 * The signed-in user's Teams chats over IC3, with live events and
 * notifications from Trouter: what a chat client (the Messages view) needs.
 * One account per client; errors are {@link TeamsOperationError}s.
 */
export class Ic3ChatClient {
    private readonly credentials: Ic3CredentialStore;
    private watching = false;

    constructor(options: Ic3DirectMessageOptions = {}, credentials?: Ic3CredentialStore) {
        this.credentials = credentials ?? new Ic3CredentialStore(options);
    }

    dispose(): void {
        this.credentials.dispose();
    }

    /** Signs in if needed and returns the account. */
    async account(signal?: AbortSignal): Promise<TeamsIc3Account & { displayName?: string }> {
        return this.credentials.run(async attempt => {
            await this.credentials.nativeSession(attempt.signal);
            const credential = await this.credentials.get(attempt.signal);
            return { tenantId: credential.tenantId ?? '', userId: credential.objectId ?? '', displayName: credential.displayName };
        }, signal);
    }

    listChats(cursor?: TeamsIc3Cursor, signal?: AbortSignal): Promise<TeamsIc3Page<TeamsIc3Chat>> {
        return this.request({ kind: 'listChats', cursor }, signal).then(result => result.page);
    }

    readMessages(chatId: string, options: { threadRootId?: string; cursor?: TeamsIc3Cursor } = {},
        signal?: AbortSignal): Promise<TeamsIc3Page<TeamsIc3Message>> {
        return this.request({ kind: 'readMessages', conversationId: chatId, ...options }, signal).then(result => result.page);
    }

    send(chatId: string, content: Ic3ChatContent, threadRootId?: string, signal?: AbortSignal,
        extras: Ic3ChatExtras = {}): Promise<string> {
        const images = extras.images?.length ? extras.images : undefined;
        return this.request({
            kind: 'sendMessage', conversationId: chatId, threadRootId, content: body(content),
            mentions: content.mentions?.length ? content.mentions : undefined, quote: extras.quote, images,
        }, signal, images ? IMAGE_TIMEOUT_MS : undefined).then(result => result.messageId);
    }

    async edit(chatId: string, messageId: string, content: Ic3ChatContent, signal?: AbortSignal): Promise<void> {
        await this.request({
            kind: 'editMessage', conversationId: chatId, messageId, content: body(content),
            mentions: content.mentions?.length ? content.mentions : undefined,
        }, signal);
    }

    /** One inline image of a chat message, by the message attachment's `attachmentId`. */
    downloadImage(attachmentId: string, signal?: AbortSignal): Promise<Buffer> {
        return this.request({ kind: 'downloadImage', attachmentId }, signal).then(result => result.data);
    }

    async delete(chatId: string, messageId: string, signal?: AbortSignal): Promise<void> {
        await this.request({ kind: 'deleteMessage', conversationId: chatId, messageId }, signal);
    }

    async react(chatId: string, messageId: string, reaction: string, signal?: AbortSignal): Promise<void> {
        await this.request({ kind: 'setReaction', conversationId: chatId, messageId, reaction }, signal);
    }

    async unreact(chatId: string, messageId: string, reaction: string, signal?: AbortSignal): Promise<void> {
        await this.request({ kind: 'removeReaction', conversationId: chatId, messageId, reaction }, signal);
    }

    async typing(chatId: string, signal?: AbortSignal): Promise<void> {
        await this.request({ kind: 'sendTyping', conversationId: chatId }, signal);
    }

    async markRead(chatId: string, upToMessageId: string, signal?: AbortSignal): Promise<void> {
        await this.request({ kind: 'markRead', conversationId: chatId, upToMessageId }, signal);
    }

    /**
     * Streams live events (and notifications, with `notify`) until
     * {@link unwatch}, {@link dispose} or a `stopped` event. One at a time.
     */
    async watch(notify: TeamsIc3NotifyPolicy | undefined, onEvent: (event: TeamsIc3LiveEvent) => void,
        signal?: AbortSignal): Promise<void> {
        const session = await this.session(signal);
        if (this.store) {this.attached(session);}
        session.watch({ notify }, event => {
            if (event.kind === 'stopped') {this.watching = false;}
            onEvent(event);
        });
        this.watching = true;
    }

    unwatch(): void {
        this.watching = false;
        this.current?.unwatch();
    }

    get isWatching(): boolean {
        return this.watching;
    }

    setNotifyPolicy(policy: TeamsIc3NotifyPolicy): void {
        this.withSession(session => session.setNotifyPolicy(policy));
    }

    setChatMuted(chatId: string, muted: boolean): void {
        this.withSession(session => session.setChatMuted(chatId, muted));
    }

    chatViewed(chatId: string): void {
        this.withSession(session => session.chatViewed(chatId));
    }

    /**
     * Keeps `store` in step with this account from now on: live events from
     * {@link watch} land in it, and {@link syncStore} and {@link backfill}
     * fill it. Re-attached to each new native session.
     */
    async attachStore(store: MessageStore, signal?: AbortSignal): Promise<StoreAccount> {
        this.store = store;
        const session = await this.session(signal);
        return this.attached(session);
    }

    /** Refreshes the chat list and the history of chats that changed into the attached store. */
    async syncStore(signal?: AbortSignal): Promise<TeamsIc3SyncReport> {
        return this.credentials.run(async attempt => {
            const session = this.current = await this.credentials.nativeSession(attempt.signal);
            this.attached(session);
            return session.syncOnce({ signal: attempt.signal });
        }, signal);
    }

    /** Reads older history of one stored conversation (a store id like `chat/…`); resolves to the messages read. */
    async backfill(conversationId: string, pages: number, signal?: AbortSignal): Promise<number> {
        return this.credentials.run(async attempt => {
            const session = this.current = await this.credentials.nativeSession(attempt.signal);
            this.attached(session);
            return session.backfill(conversationId, pages, { signal: attempt.signal });
        }, signal);
    }

    private store?: MessageStore;
    private storeSession?: TeamsIc3Session;
    private storeAccount?: StoreAccount;

    private attached(session: TeamsIc3Session): StoreAccount {
        if (!this.store) {
            throw new TeamsOperationError('no message store is attached', 'ic3', 'configuration', 'not-attempted');
        }
        if (this.storeSession !== session || !this.storeAccount) {
            this.storeAccount = session.attachStore(this.store);
            this.storeSession = session;
        }
        return this.storeAccount;
    }

    private current?: TeamsIc3Session;

    private async session(signal?: AbortSignal): Promise<TeamsIc3Session> {
        return this.credentials.run(async attempt => {
            this.current = await this.credentials.nativeSession(attempt.signal);
            return this.current;
        }, signal);
    }

    /** Settings for a running watch; without one there is nothing to change. */
    private withSession(change: (session: TeamsIc3Session) => void): void {
        if (!this.current || !this.watching) {
            throw new TeamsOperationError('no live Teams watch is running', 'ic3', 'unavailable', 'not-attempted');
        }
        try {
            change(this.current);
        } catch {
            throw new TeamsOperationError('Teams watch setting was refused', 'ic3', 'invalid-target', 'not-attempted');
        }
    }

    private request<K extends TeamsIc3Request['kind']>(request: Extract<TeamsIc3Request, { kind: K }>,
        signal?: AbortSignal, timeoutMs = 60_000): Promise<TeamsIc3Result<K>> {
        return this.credentials.run(async attempt => {
            const session = this.current = await this.credentials.nativeSession(attempt.signal);
            if (ic3RequestWrites(request.kind)) {attempt.startWrite();}
            return session.request<K>(request, { signal: attempt.signal, timeoutMs });
        }, signal);
    }
}

function body(content: Ic3ChatContent): { type: 'text' | 'html'; value: string } {
    return { type: content.html ? 'html' : 'text', value: content.text };
}
