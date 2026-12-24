/**
 * The Teams channel bridge when `coc-server` owns it
 * (`COC_STORE_OWNER_TEAMS_CONNECTION=server`): its settings, the connection
 * and the attempts to connect are there (`rust/server/src/teams_connection` in
 * coc-native), and no {@link TeamsMessagingManager} is made. This process keeps
 * the newest status it was told, lists the sign-ins that wait for the user,
 * runs the commands and answers on the messages that `coc-server` hands it,
 * and asks it to send and to sign in.
 */
import * as os from 'os';
import * as path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Readable } from 'node:stream';
import {
    AuthError, downloadInboundImage, formatTeamsOutbound, ImageDownloadError, internalChannel, TeamsOperationError,
    type ImageDownloadErrorCode, type InboundTeamsMessage, type InternalChannelClient, type TeamsAttempt, type TeamsEventType, type TeamsOutboundSource, type TeamsSkipReason,
} from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';
import { getServerLogger } from '../logging/server-logger';
import { teamsConnectionParts, type MessagingConnectionOps } from '../rpc/messaging-connections';
import { TeamsBindingReleaseError, type TeamsAnswerRelay } from './teams-answer-relay';
import { TeamsMessageNotSentError, type TeamsConnection, type TeamsMessagingConfig, type TeamsMessagingStatus } from './teams-messaging-manager';
import { disposeTeamsMessagingCredentials, disposeTeamsOAuthCredentials, getTeamsMessagingCredential, TEAMS_MESSAGING_AUTH } from './teams-native-auth';
import type { SignInCredential, TeamsOAuthFlow } from './teams-oauth-flow';

/** Longer than `coc-server` takes to find or make the team and channel. */
const CALL_TIMEOUT_MS = 200_000;

/** `coc-server`'s status. `connection` is the number of the current connection, or of the next one. */
interface FrontStatus {
    revision: number;
    connection: number;
    accountId: string | null;
    accountKey: string | null;
    shown: TeamsMessagingStatus;
}

type Failure =
    | { kind: 'invalid' | 'failed' | 'not-sent'; message: string }
    | { kind: 'send'; message: string; code: TeamsOperationError['code']; outcome: TeamsOperationError['outcome']; retryAfterMs?: number };
type Answer<T> = { status: FrontStatus } & ({ value: T } | { error: Failure });
type FrontMessage = Omit<InboundTeamsMessage, 'images'> & { images?: (string | null)[] };

/** Until `coc-server` has read the settings. */
const UNREAD: TeamsMessagingStatus = {
    connectionId: null, channelReadBackend: 'graph', outboundBackend: 'graph', enableTrouter: false,
    notificationStatus: { state: 'disabled', error: null }, ic3Region: null, enabled: false, status: 'disconnected',
    error: null, botName: 'CoC', tenantId: null, clientId: null, authStatus: null,
};

export interface FrontTeamsConnectionOptions {
    getObservabilityEnabled?: () => boolean;
    channel?: Pick<InternalChannelClient, 'call'>;
}

export class FrontTeamsConnection implements TeamsConnection {
    private readonly channel: Pick<InternalChannelClient, 'call'>;
    private readonly configured: Promise<unknown>;
    private readonly regionListeners = new Set<() => void>();
    /** The connection whose message is being handled. */
    private readonly handling = new AsyncLocalStorage<number>();
    private status: FrontStatus = { revision: -1, connection: 0, accountId: null, accountKey: null, shown: UNREAD };
    private messageHandler: Parameters<TeamsConnection['setMessageHandler']>[0] | null = null;
    private imageLifecycle?: { start: () => void; stop: () => void };
    private oauthFlow: TeamsOAuthFlow | null = null;
    private answerRelay: TeamsAnswerRelay | null = null;
    private answerRelayUnsubscribe?: () => void;
    private isAnswerRelayEnabled: () => boolean = () => false;

    constructor(private readonly dataDir: string, private readonly options: FrontTeamsConnectionOptions = {}) {
        this.channel = options.channel ?? internalChannel();
        this.configured = this.run('configure', { dataDir: path.resolve(dataDir), hostname: os.hostname() });
        // Every call reports it.
        this.configured.catch(() => undefined);
    }

    // Status and settings.

    getStatus(): TeamsMessagingStatus { return this.status.shown; }

    async readStatus(): Promise<TeamsMessagingStatus> {
        await this.call('status');
        return this.getStatus();
    }

    updateConfig(patch: Partial<TeamsMessagingConfig>): Promise<void> { return this.call('update', patch); }

    getIc3Region() { return this.status.shown.ic3Region ?? null; }

    adoptIc3Region(region: string): Promise<boolean> { return this.call('adopt-region', { region }); }

    onIc3RegionChange(listener: () => void): () => void {
        this.regionListeners.add(listener);
        return () => { this.regionListeners.delete(listener); };
    }

    getMirrorAccountKey(): string | undefined { return this.status.accountKey ?? undefined; }

    isMirrorSender({ botAuthored, senderAadId }: InboundTeamsMessage): boolean | undefined {
        if (botAuthored) {return false;}
        const { accountId } = this.status;
        return accountId && senderAadId ? senderAadId.toLowerCase() === accountId.toLowerCase() : undefined;
    }

    /** A status from `coc-server`; one older than the last is dropped. */
    changed(status: FrontStatus): void {
        if (status.revision < this.status.revision) {return;}
        const before = this.status;
        this.status = status;
        if (status.connection !== before.connection) {this.oauthFlow?.cancel();}
        const [was, is] = [before, status].map(({ connection, shown }) => shown.status === 'connected' ? connection : undefined);
        if (was !== is) {
            if (was !== undefined) {this.imageLifecycle?.stop();}
            if (is !== undefined) {this.imageLifecycle?.start();}
        }
        if ((status.shown.ic3Region ?? null) !== (before.shown.ic3Region ?? null)) {
            for (const listener of [...this.regionListeners]) {listener();}
        }
    }

    // Sign-in.

    setOAuthFlow(flow: TeamsOAuthFlow): void { this.oauthFlow = flow; }

    startOAuth(serverUrl: string, context?: { workspaceId?: string; processId?: string }) { return this.signIn().start(serverUrl, context); }

    async startMessagingOAuth() {
        await this.configured;
        const flow = this.signIn();
        this.getMessagingCredential();
        return flow.start(TEAMS_MESSAGING_AUTH, undefined, 'Teams messaging');
    }

    cancelOAuth(requestId: string): void { this.oauthFlow?.cancel(requestId); }
    isOAuthPending(requestId: string): boolean { return this.oauthFlow?.isPending(requestId) ?? false; }

    getMessagingCredential() {
        const { tenantId, clientId } = this.status.shown;
        if (!tenantId) {throw new RangeError('Configure the Teams messaging tenant ID and sign in');}
        return getTeamsMessagingCredential(this.dataDir, tenantId, clientId ?? undefined);
    }

    /** A sign-in that `coc-server` makes; it also saves the credential. */
    getMessagingSignIn(): SignInCredential {
        let id: string | undefined;
        return {
            beginBrowser: async () => {
                const begun = await this.call<{ id: string; authorizationUrl: string }>('sign-in');
                id = begun.id;
                return { authorizationUrl: begun.authorizationUrl };
            },
            wait: async () => {
                const { code } = await this.call<{ code: AuthError['code'] | null }>('sign-in-done', { id });
                if (code) {throw new AuthError(code);}
                // Credentials made before still know of no account.
                disposeTeamsMessagingCredentials(this.dataDir);
            },
            cancelSignIn: () => { if (id) {this.call('cancel-sign-in', { id }).catch(reportFailure);} },
        };
    }

    private signIn(): TeamsOAuthFlow {
        if (!this.oauthFlow) {throw new Error('Teams authentication is unavailable');}
        return this.oauthFlow;
    }

    // The connection.

    async connect(): Promise<void> {
        await this.call('connect', { observe: this.observe() });
        try {
            await this.answerRelay?.reconnected();
        } catch (error) {
            if (!(error instanceof TeamsBindingReleaseError)) {
                await this.call('disconnect', { error: (error as Error).message });
                throw error;
            }
            console.error('[teams-answer-relay] Binding release reconciliation failed');
        }
    }

    disconnect(): Promise<void> { return this.call('disconnect'); }

    /** `coc-server` may be gone already, and its connection with it. */
    disconnectForShutdown(): Promise<void> { return this.disconnect().catch(reportFailure); }

    dispose(): void {
        void this.disconnectForShutdown();
        disposeTeamsMessagingCredentials(this.dataDir);
        disposeTeamsOAuthCredentials(this.dataDir);
        this.answerRelayUnsubscribe?.();
        this.answerRelay?.dispose();
    }

    setImageLifecycle(lifecycle: { start: () => void; stop: () => void }): void { this.imageLifecycle = lifecycle; }

    setAnswerRelay(relay: TeamsAnswerRelay, unsubscribe: (() => void) | undefined, isEnabled: () => boolean): void {
        this.answerRelay = relay;
        this.answerRelayUnsubscribe = unsubscribe;
        this.isAnswerRelayEnabled = isEnabled;
    }

    setMessageHandler(handler: Parameters<TeamsConnection['setMessageHandler']>[0]): void { this.messageHandler = handler; }

    async sendMessage(text: string, replyTo?: string, source: TeamsOutboundSource = 'markdown'): Promise<string> {
        const sent = await this.call<{ messageId: string; teamId: string; channelId: string }>(
            'send', { html: formatTeamsOutbound(text, source), replyTo, connection: this.handling.getStore(), observe: this.observe() });
        if (replyTo) {this.relay()?.recordOutbound(sent.teamId, sent.channelId, replyTo, sent.messageId);}
        return sent.messageId;
    }

    reactToChannelMessage({ messageId, channelId }: InboundTeamsMessage): Promise<void> {
        return this.call('react', { messageId, channelId, connection: this.handling.getStore() });
    }

    // The attempts to connect.

    getAttemptHistory(): Promise<TeamsAttempt[]> { return this.call('attempts'); }

    recordEvent(type: TeamsEventType, reason?: TeamsSkipReason): void {
        if (!this.observe()) {return;}
        this.call('event', { type, reason, connection: this.handling.getStore(), observe: true }).catch(reportFailure);
    }

    // What `coc-server` asks while it reads the channel.

    /** The threads to read replies of, after noting the ones it `found`. */
    threads(teamId: string, channelId: string, found: FrontMessage[]) {
        const relay = this.relay();
        for (const root of found) {relay?.recordDiscoveredRoot(teamId, asInbound(root));}
        return { readReplies: this.isAnswerRelayEnabled(), observe: this.observe(), roots: relay?.threadRoots(teamId, channelId) ?? [] };
    }

    /** Which messages were sent from here, or were handled before. */
    known(teamId: string, messages: FrontMessage[]): ('own' | 'seen' | null)[] {
        const relay = this.relay();
        return messages.map(asInbound).map(message => relay?.isOwnReply(teamId, message) ? 'own' : relay?.hasSeenReply(teamId, message) ? 'seen' : null);
    }

    /** Handles a new message; one answered with an error comes again. */
    async received(status: FrontStatus, connection: number, { images, ...sent }: FrontMessage): Promise<{ error?: string }> {
        this.changed(status);
        if (connection !== this.status.connection) {return {};}
        if (!this.messageHandler) {return { error: 'Teams command router is unavailable' };}
        const message: InboundTeamsMessage = images?.length ? { ...sent, images: images.map(url => this.image(url, connection)) } : sent;
        try {
            await this.handling.run(connection, () => this.messageHandler!(message, type => this.recordEvent(type)));
            const teamId = status.shown.teamId;
            const relay = this.relay();
            if (teamId && message.replyToMessageId && relay?.hasInbound(message)) {relay.recordSeenReply(teamId, message);}
            return {};
        } catch (error) {
            return { error: error instanceof Error && error.message || 'Failed to handle the message' };
        }
    }

    private image(url: string | null, connection: number): NonNullable<InboundTeamsMessage['images']>[number] {
        let mimeType = '';
        return {
            get mimeType() { return mimeType; },
            download: options => downloadInboundImage(() => mimeType, async () => {
                if (url === null) {throw new ImageDownloadError('unsupported');}
                const image = await this.call<{ mimeType: string; data: string } | { code: ImageDownloadErrorCode }>(
                    'image', { url, maxBytes: options.maxBytes, connection });
                if ('code' in image) {throw new ImageDownloadError(image.code);}
                mimeType = image.mimeType;
                return Readable.from([Buffer.from(image.data, 'base64')]);
            }, options),
        };
    }

    private relay(): TeamsAnswerRelay | null { return this.isAnswerRelayEnabled() ? this.answerRelay : null; }

    private observe(): boolean { return this.options.getObservabilityEnabled?.() ?? false; }

    private async call<T>(op: string, body: object = {}): Promise<T> {
        await this.configured;
        return this.run<T>(op, body);
    }

    private async run<T>(op: string, body: object): Promise<T> {
        const answer = await this.channel.call<Answer<T>>('teams_connection', op, body, CALL_TIMEOUT_MS);
        this.changed(answer.status);
        if ('error' in answer) {throw failed(answer.error);}
        return answer.value;
    }
}

/** What the connection in this process throws for `failure`. */
function failed(failure: Failure): Error {
    switch (failure.kind) {
        case 'invalid': return new RangeError(failure.message);
        case 'failed': return new Error(failure.message);
        case 'not-sent': return new TeamsMessageNotSentError();
        case 'send': return new TeamsOperationError(failure.message, 'graph', failure.code, failure.outcome, failure.retryAfterMs);
    }
}

/** A message for the relay's records, which hold no images. */
function asInbound({ images: _images, ...message }: FrontMessage): InboundTeamsMessage { return message; }

function reportFailure(error: unknown): void {
    getServerLogger().warn({ error: (error as Error).message }, 'coc-server was not told about the Teams connection');
}

/** What `coc-server`'s Teams connection asks and tells this server; nothing while Node owns it. */
export function teamsConnectionFrontRegistration({ teamsConnection, messagingConnections }: {
    teamsConnection: FrontTeamsConnection | undefined;
    messagingConnections: MessagingConnectionOps;
}): FrontRegistration {
    return {
        events: {
            /** The connection's status after a change, as JSON text. */
            'teams-connection-status': { fields: ['status'], handle: ({ status }) => teamsConnection?.changed(JSON.parse(status)) },
        },
        queries: {
            'teams-channel-threads': async ({ teamId, channelId, found }) =>
                teamsConnection?.threads(teamId as string, channelId as string, found as FrontMessage[]),
            'teams-channel-known': async ({ teamId, messages }) => teamsConnection?.known(teamId as string, messages as FrontMessage[]),
            /** Answered once the message is handled. */
            'teams-channel-message': async ({ status, connection, message }) =>
                teamsConnection?.received(status as FrontStatus, connection as number, message as FrontMessage),
            'teams-connection-parts': async () => teamsConnection && teamsConnectionParts(messagingConnections),
            /** Connects for Admin: the answers that wait here go on once `coc-server` has the channel. */
            'teams-connection-connect': async () => teamsConnection?.connect().then(() => ({}), (error: Error) => ({ error: error.message || 'Failed to connect' })),
            /** Starts a sign-in for Admin, listed here until the user is done. */
            'teams-connection-sign-in': async () => {
                if (!teamsConnection) {return undefined;}
                const start = messagingConnections.teams?.startSignIn;
                if (!start) {return { error: 'Teams sign-in is unavailable', kind: 'unavailable' };}
                return start().then(signIn => ({ signIn }), (error: Error & { statusCode?: number }) => (
                    { error: error.message || 'Failed to sign in', kind: error.statusCode === 400 ? 'invalid' : 'failed' }));
            },
        },
    };
}
