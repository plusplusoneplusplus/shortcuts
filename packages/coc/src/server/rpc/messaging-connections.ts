/**
 * MessagingService connection RPCs: the Teams and WhatsApp messaging
 * connections and the accounts of other networks, as the Settings page reads and edits them.
 *
 * They call the typed connection operations built beside each manager
 * (`messaging/teams-messaging-handler.ts`, `whatsapp-messaging-handler.ts`, `account-chats-runtime.ts`)
 * and the IC3 own-commands and reactions runtimes' status; an op's
 * {@link APIError} becomes the matching ConnectError.
 */

import { create, type JsonObject } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    CHAT_NETWORKS, ChannelBindingSchema, MessagingGroupSchema, MessagingProvider, type ChannelBinding, type MessagingService,
} from '@plusplusoneplusplus/coc-api';
import type { AccountChatsRuntime } from '../messaging/account-chats-runtime';
import type { FrontAccountChats } from '../messaging/front-account-chats';
import type { TeamsMessagingOps } from '../messaging/teams-messaging-handler';
import type { WhatsAppMessagingOps } from '../messaging/whatsapp-messaging-handler';
import { toConnectError } from './api-error';

/** The messaging connections MessagingService exposes; any part may be absent. */
export interface MessagingConnectionOps {
    teams?: TeamsMessagingOps;
    whatsapp?: WhatsAppMessagingOps;
    /** One per network with accounts, such as Slack. */
    accounts?: Pick<AccountChatsRuntime, 'network' | 'getStatus' | 'updateConfig' | 'reconnect'>[];
    /** The accounts when `coc-server` has them, instead of `accounts`. */
    frontAccounts?: Pick<FrontAccountChats, 'isAbout' | 'connections'>;
    /** IC3 own-commands connectivity status, when that runtime runs; a promise when `coc-server` runs it. */
    teamsIc3OwnCommandsStatus?: () => unknown;
    /** Teams reactions runtime status, when that runtime runs. */
    teamsReactionsStatus?: () => unknown;
}

export type MessagingConnectionRpcs = Pick<ServiceImpl<typeof MessagingService>,
    'getMessagingConnection' | 'updateMessagingConnection' | 'startMessagingSignIn' | 'listMessagingConnectionAttempts'
    | 'getMessagingConnectionAttempt' | 'listMessagingGroups' | 'createMessagingGroup' | 'getChannelBinding'
    | 'listChannelBindingChats' | 'updateChannelBinding'>;

/** A JSON object (google.protobuf.Struct), dropping undefined fields. */
const struct = (value: unknown): JsonObject => (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : {}) as JsonObject;

function teamsOnly(provider: MessagingProvider): void {
    if (provider !== MessagingProvider.TEAMS) {throw new ConnectError('only Teams has this', Code.InvalidArgument);}
}

const binding = (b: { workspaceId: string; processId: string; title?: string }): ChannelBinding =>
    create(ChannelBindingSchema, { repoId: b.workspaceId, chatId: b.processId, title: b.title ?? '' });

function teams(ops: MessagingConnectionOps): TeamsMessagingOps {
    if (!ops.teams) {throw new ConnectError('Teams messaging is unavailable', Code.NotFound);}
    return ops.teams;
}

function whatsapp(ops: MessagingConnectionOps): WhatsAppMessagingOps {
    if (!ops.whatsapp) {throw new ConnectError('WhatsApp messaging is unavailable', Code.NotFound);}
    return ops.whatsapp;
}

/** What every connection answers. */
interface Connection {
    getStatus(): unknown;
    updateConfig(config: JsonObject): unknown;
    reconnect(body: { repair?: boolean }): Promise<{ status: unknown }>;
}

function connection(ops: MessagingConnectionOps, provider: MessagingProvider): Connection {
    if (provider === MessagingProvider.TEAMS) {return teams(ops);}
    if (provider === MessagingProvider.WHATSAPP) {return whatsapp(ops);}
    const account = ops.accounts?.find(a => CHAT_NETWORKS[a.network.id].provider === provider);
    if (!account) {throw new ConnectError('provider is required', Code.InvalidArgument);}
    return account;
}

/** An optional status: absent or failing = unset. */
async function optional(read: (() => unknown) | undefined): Promise<JsonObject | undefined> {
    if (!read) {return undefined;}
    try { return struct(await read()); } catch { return undefined; }
}

/** The parts of the Teams connection's answer that stay in this server when `coc-server` owns the connection. */
export async function teamsConnectionParts(ops: MessagingConnectionOps) {
    return {
        features: teams(ops).getFeatures(),
        ownCommands: await optional(ops.teamsIc3OwnCommandsStatus),
        reactions: await optional(ops.teamsReactionsStatus),
    };
}

/** Runs an op, turning its error into a ConnectError. */
async function connect<T>(run: () => T | Promise<T>): Promise<T> {
    try { return await run(); } catch (error) { throw toConnectError(error); }
}

/** Connection RPCs over the messaging connection ops. */
export function createMessagingConnectionRpcs(ops: MessagingConnectionOps = {}): MessagingConnectionRpcs {
    return {
        getMessagingConnection: (req, context) => connect(async () => {
            if (ops.frontAccounts?.isAbout(req)) {return ops.frontAccounts.connections.getMessagingConnection(req, context);}
            const current = struct(await connection(ops, req.provider).getStatus());
            if (req.provider !== MessagingProvider.TEAMS) {return { status: current };}
            return {
                status: current,
                ic3OwnCommands: await optional(ops.teamsIc3OwnCommandsStatus),
                reactions: await optional(ops.teamsReactionsStatus),
            };
        }),

        updateMessagingConnection: (req, context) => connect(async () => {
            if (ops.frontAccounts?.isAbout(req)) {return ops.frontAccounts.connections.updateMessagingConnection(req, context);}
            const target = connection(ops, req.provider);
            const config: JsonObject = req.config ?? {};
            let next: unknown;
            if (Object.keys(config).length > 0) {
                next = await target.updateConfig(config);
            }
            if (req.reconnect) {
                next = (await target.reconnect(req.repair ? { repair: true } : {})).status;
            }
            if (next === undefined && Object.keys(config).length === 0) {
                throw new ConnectError('Provide config fields or reconnect', Code.InvalidArgument);
            }
            // WhatsApp's config write answers { ok }, so read the status after it.
            if (!next || (next as { ok?: unknown }).ok === true) {next = await target.getStatus();}
            return { status: struct(next) };
        }),

        startMessagingSignIn: req => connect(async () => {
            teamsOnly(req.provider);
            const start = teams(ops).startSignIn;
            if (!start) {throw new ConnectError('Teams sign-in is unavailable', Code.NotFound);}
            return { signIn: struct(await start()) };
        }),

        listMessagingConnectionAttempts: req => connect(async () => {
            teamsOnly(req.provider);
            const page = await teams(ops).listAttempts({ offset: Math.max(0, req.offset), limit: req.limit > 0 ? req.limit : 20 });
            return { attempts: page.attempts.map(struct), total: page.total, nextOffset: page.nextOffset ?? -1 };
        }),

        getMessagingConnectionAttempt: req => connect(async () => {
            teamsOnly(req.provider);
            return { attempt: struct((await teams(ops).getAttempt(req.id)).attempt) };
        }),

        listMessagingGroups: req => connect(async () => {
            if (req.provider !== MessagingProvider.WHATSAPP) {throw new ConnectError('only WhatsApp has groups', Code.InvalidArgument);}
            const answer = await whatsapp(ops).listGroups();
            return { groups: answer.groups.map(g => create(MessagingGroupSchema, { id: g.jid, name: g.name })) };
        }),

        createMessagingGroup: req => connect(async () => {
            if (req.provider !== MessagingProvider.WHATSAPP) {throw new ConnectError('only WhatsApp has groups', Code.InvalidArgument);}
            const g = await whatsapp(ops).createGroup({ name: req.name });
            return { group: create(MessagingGroupSchema, { id: g.jid, name: g.name }) };
        }),

        getChannelBinding: () => connect(async () => {
            const answer = await teams(ops).getChannelBinding();
            return { ...(answer.binding ? { binding: binding(answer.binding) } : {}), unavailable: answer.unavailable };
        }),

        listChannelBindingChats: req => connect(async () => {
            const answer = await teams(ops).listBindableChats({ workspaceId: req.repoId, offset: Math.max(0, req.offset) });
            return {
                chats: answer.chats.map(c => binding({ workspaceId: req.repoId, processId: c.id, title: c.title })),
                nextOffset: answer.nextOffset ?? -1,
            };
        }),

        updateChannelBinding: req => connect(async () => {
            const expectedBinding = req.expectUnbound ? null
                : req.expected ? { workspaceId: req.expected.repoId, processId: req.expected.chatId } : undefined;
            const answer = await teams(ops).setChannelBinding({
                workspaceId: req.binding?.repoId, processId: req.binding?.chatId,
                ...(expectedBinding !== undefined ? { expectedBinding } : {}),
            });
            return { binding: binding(answer) };
        }),
    };
}
