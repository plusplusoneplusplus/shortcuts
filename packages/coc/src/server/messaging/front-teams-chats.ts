/**
 * The Messages view's Teams chats and channels when `coc-server` owns them
 * (`COC_STORE_OWNER_TEAMS_CHATS=server`): the sign-in, the live connection and
 * the message store are there (`rust/server/src/teams_chats` in coc-native),
 * and neither {@link TeamsChatsRuntime} nor `TeamsChannelsRuntime` is made. This process tells it which
 * region is set and whether Messages is on, hands it the requests that end
 * here, and passes its live events to the clients that watch.
 */
import { create, fromJson, fromJsonString, toJsonString, type DescMethodUnary } from '@bufbuild/protobuf';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import { codeFromString } from '@connectrpc/connect/protocol-connect';
import { MessagingService, WatchMessagesResponseSchema, type WatchMessagesRequest, type WatchMessagesResponse } from '@plusplusoneplusplus/coc-api';
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';
import { getServerLogger } from '../logging/server-logger';
import { liveQueue } from './live-queue';
import type { TeamsMessagingManager } from './teams-messaging-manager';

/** Longer than `coc-server` gives Teams for a send with images. */
const CALL_TIMEOUT_MS = 200_000;

const METHODS = [
    'getMessagingStatus', 'listConversations', 'listChatMessages', 'sendChatMessage', 'getChatImage', 'editChatMessage',
    'deleteChatMessage', 'setReaction', 'sendTyping', 'searchMessages', 'updateConversation',
] as const;
const CHANNEL_METHODS = ['listTeams', 'listChannelPosts', 'listPostReplies', 'sendChannelMessage'] as const;
type Methods<Name extends keyof ServiceImpl<typeof MessagingService>> = Pick<ServiceImpl<typeof MessagingService>, Name>;
/** The methods about Teams chats, whichever process answers them. */
export type TeamsChatMethods = Methods<typeof METHODS[number]>;
/** The methods about Teams channels, whichever process answers them. */
export type TeamsChannelMethods = Methods<typeof CHANNEL_METHODS[number]>;

export interface FrontTeamsChatsOptions {
    dataDir: string;
    teams: Pick<TeamsMessagingManager, 'getIc3Region' | 'adoptIc3Region' | 'onIc3RegionChange'>;
    enabled: boolean;
    channel?: Pick<InternalChannelClient, 'call'>;
}

export class FrontTeamsChats {
    private readonly channel: Pick<InternalChannelClient, 'call'>;
    private readonly subscribers = new Set<(event: WatchMessagesResponse) => void>();
    private readonly unsubscribeRegion: () => void;
    private enabled: boolean;
    /** What `coc-server` was told last; each telling waits for the one before. */
    private told: Promise<unknown> = Promise.resolve();

    constructor(private readonly options: FrontTeamsChatsOptions) {
        this.channel = options.channel ?? internalChannel();
        this.enabled = options.enabled;
        this.configure();
        this.unsubscribeRegion = options.teams.onIc3RegionChange(() => this.configure());
    }

    setEnabled(enabled: boolean): void {
        if (enabled === this.enabled) {return;}
        this.enabled = enabled;
        this.configure();
    }

    /** `coc-server` found the user's region; done once it uses it. */
    async regionFound(region: string): Promise<void> {
        this.options.teams.adoptIc3Region(region as Parameters<TeamsMessagingManager['adoptIc3Region']>[0]);
        await this.told;
    }

    /** One live event, a `WatchMessagesResponse` as JSON text. */
    liveEvent(text: string): void {
        const event = fromJsonString(WatchMessagesResponseSchema, text, { ignoreUnknownFields: true });
        for (const push of this.subscribers) {push(event);}
    }

    readonly methods = Object.fromEntries([...METHODS, ...CHANNEL_METHODS].map(name => [name, (request: never) => this.call(MessagingService.method[name], request)])) as unknown as TeamsChatMethods & TeamsChannelMethods;

    watch(_request: WatchMessagesRequest, context: HandlerContext): AsyncIterable<WatchMessagesResponse> {
        const reconcile = (reason: string, totalUnread: number) => create(WatchMessagesResponseSchema, {
            event: { case: 'reconcile', value: { $typeName: 'coc.v1.Reconcile', reason } }, totalUnread,
        });
        return liveQueue<WatchMessagesResponse>(context.signal, push => {
            this.subscribers.add(push);
            return () => {
                this.subscribers.delete(push);
                if (this.subscribers.size === 0) {this.tellViewers().catch(reportFailure);}
            };
        }, async () => {
            const status = fromJson(WatchMessagesResponseSchema, await this.tellViewers().catch(unavailable), { ignoreUnknownFields: true });
            return [status, reconcile('startup', status.totalUnread)];
        }, newest => reconcile('overflow', newest.totalUnread));
    }

    dispose(): void {
        this.unsubscribeRegion();
        this.subscribers.clear();
    }

    private configure(): void {
        this.tell('configure', () => ({ dataDir: this.options.dataDir, region: this.options.teams.getIc3Region(), enabled: this.enabled }))
            .catch(reportFailure);
    }

    /** Whether anyone watches; answers the status as a live event. */
    private tellViewers(): Promise<never> {
        return this.tell('watch', () => ({ viewers: this.subscribers.size > 0 }));
    }

    private tell(op: string, body: () => object): Promise<never> {
        const answer = this.told.then(() => this.channel.call<never>('teams_chats', op, body()));
        this.told = answer.catch(() => undefined);
        return answer;
    }

    private async call(method: DescMethodUnary, request: never): Promise<never> {
        await this.told;
        const body = { method: method.name, request: toJsonString(method.input, request) };
        const answer = await this.channel.call<string | { code: string; message: string }>('teams_chats', 'call', body, CALL_TIMEOUT_MS).catch(unavailable);
        if (typeof answer !== 'string') {throw new ConnectError(answer.message, codeFromString(answer.code) ?? Code.Internal);}
        return fromJsonString(method.output, answer, { ignoreUnknownFields: true }) as never;
    }
}

function unavailable(): never {
    throw new ConnectError('Teams chats did not answer', Code.Unavailable);
}

function reportFailure(error: unknown): void {
    getServerLogger().warn({ error: (error as Error).message }, 'coc-server was not told about the Teams chats');
}

/** What `coc-server`'s Teams chats tell this server; nothing while Node owns them. */
export function teamsChatsFrontRegistration({ teamsChats }: { teamsChats: FrontTeamsChats | undefined }): FrontRegistration {
    return {
        events: {
            /** A live event of the Teams chats, a `WatchMessagesResponse` as JSON text. */
            'teams-chats-event': { fields: ['event'], handle: ({ event }) => teamsChats?.liveEvent(event) },
            /** The front found the user's Teams region, and uses it once this is answered. */
            'teams-region-found': { fields: ['region'], handle: ({ region }) => teamsChats?.regionFound(region) },
        },
    };
}
