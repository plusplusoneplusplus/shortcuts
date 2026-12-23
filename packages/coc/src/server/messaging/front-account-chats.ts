/**
 * The Messages view's Slack and Telegram accounts when `coc-server` owns them
 * (`COC_STORE_OWNER_ACCOUNT_CHATS=server`): the sign-ins, the live connections
 * and the message stores are there (`rust/server/src/account_chats` in
 * coc-native), and no {@link AccountChatsRuntime} is made. This process hands it
 * the requests that end here, and passes its live events to the clients that watch.
 */
import * as path from 'path';
import { fromJson, fromJsonString, toJsonString, type DescMethodUnary, type JsonValue } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { codeFromString } from '@connectrpc/connect/protocol-connect';
import {
    ACCOUNT_NETWORKS, CHAT_NETWORKS, MessagingProvider, MessagingService, networkOf, WatchMessagesResponseSchema, type AccountNetwork, type WatchMessagesResponse,
} from '@plusplusoneplusplus/coc-api';
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import { usesSystemSecretStore } from '../accounts/github-tokens';
import type { FrontRegistration } from '../front-events';
import { getServerLogger } from '../logging/server-logger';
import { ACCOUNT_METHODS, type AccountChats, type AccountEvent, type AccountMethods } from '../rpc/messaging-accounts';
import type { MessagingConnectionRpcs } from '../rpc/messaging-connections';
import type { NotifySettings } from '../rpc/messaging-requests';

/** Longer than `coc-server` gives a network for a send with images. */
const CALL_TIMEOUT_MS = 200_000;
const CONNECTION_METHODS = ['getMessagingConnection', 'updateMessagingConnection'] as const;

/** What a request can be about. */
interface About { provider?: MessagingProvider; conversationId?: string; teamId?: string }

export interface FrontAccountChatsOptions {
    dataDir: string;
    /** Test overrides, as in `ExecutionServerOptions`. */
    slackApiUrl?: string;
    telegramMockAddress?: string;
    channel?: Pick<InternalChannelClient, 'call'>;
}

export class FrontAccountChats implements AccountChats {
    readonly methods: AccountMethods;
    readonly connections: Pick<MessagingConnectionRpcs, typeof CONNECTION_METHODS[number]>;
    totalUnread = 0;
    private readonly channel: Pick<InternalChannelClient, 'call'>;
    private readonly subscribers = new Set<(event: AccountEvent) => void>();
    private readonly opened: Promise<unknown>;

    constructor({ dataDir, slackApiUrl, telegramMockAddress, channel }: FrontAccountChatsOptions) {
        this.channel = channel ?? internalChannel();
        const calls = (names: readonly (keyof typeof MessagingService.method)[]) => Object.fromEntries(
            names.map(name => [name, (request: never) => this.call(MessagingService.method[name], request)]));
        this.methods = calls(ACCOUNT_METHODS) as unknown as AccountMethods;
        this.connections = calls(CONNECTION_METHODS) as unknown as typeof this.connections;
        const config = { dataDir: path.resolve(dataDir), osStore: usesSystemSecretStore(), slackApiUrl, telegramMockAddress };
        this.opened = this.channel.call('account_chats', 'configure', config);
        this.opened.catch(reportFailure);
    }

    isAbout(request: About): boolean {
        return network(request) !== undefined;
    }

    async setNotify(settings: NotifySettings): Promise<void> {
        await this.tell('notify', settings);
    }

    async states(): Promise<AccountEvent[]> {
        const states = await this.tell<JsonValue[]>('watch', { viewers: this.subscribers.size > 0 });
        return states.map(state => this.read(fromJson(WatchMessagesResponseSchema, state, { ignoreUnknownFields: true })));
    }

    subscribe(listener: (event: AccountEvent) => void): () => void {
        this.subscribers.add(listener);
        return () => {
            this.subscribers.delete(listener);
            if (this.subscribers.size === 0) {this.states().catch(reportFailure);}
        };
    }

    /** One live event, a `WatchMessagesResponse` as JSON text. */
    liveEvent(text: string): void {
        const event = this.read(fromJsonString(WatchMessagesResponseSchema, text, { ignoreUnknownFields: true }));
        for (const push of [...this.subscribers]) {push(event);}
    }

    dispose(): void {
        this.subscribers.clear();
    }

    private read({ event, totalUnread }: WatchMessagesResponse): AccountEvent {
        this.totalUnread = totalUnread;
        return event;
    }

    private async tell<T>(op: string, body: object): Promise<T> {
        await this.opened.catch(unavailable);
        return this.channel.call<T>('account_chats', op, body, CALL_TIMEOUT_MS).catch(unavailable);
    }

    private async call(method: DescMethodUnary, request: never): Promise<never> {
        const answer = await this.tell<string | { code: string; message: string }>('call', {
            network: network(request), method: method.name, request: toJsonString(method.input, request),
        });
        if (typeof answer !== 'string') {throw new ConnectError(answer.message, codeFromString(answer.code) ?? Code.Internal);}
        return fromJsonString(method.output, answer, { ignoreUnknownFields: true }) as never;
    }
}

function network(request: About): AccountNetwork | undefined {
    return ACCOUNT_NETWORKS.find(id => request.provider === CHAT_NETWORKS[id].provider || [request.conversationId, request.teamId].some(of => networkOf(of ?? '') === id));
}

function unavailable(): never {
    throw new ConnectError('The connected accounts did not answer', Code.Unavailable);
}

function reportFailure(error: unknown): void {
    getServerLogger().warn({ error: (error as Error).message }, 'coc-server was not told about the connected accounts');
}

/** What `coc-server`'s accounts tell this server; nothing while Node owns them. */
export function accountChatsFrontRegistration({ accountChats }: { accountChats: FrontAccountChats | undefined }): FrontRegistration {
    return {
        events: {
            /** A live event of an account, a `WatchMessagesResponse` as JSON text. */
            'account-chats-event': { fields: ['event'], handle: ({ event }) => accountChats?.liveEvent(event) },
        },
    };
}
