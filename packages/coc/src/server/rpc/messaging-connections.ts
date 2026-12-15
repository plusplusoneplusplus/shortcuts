/**
 * MessagingService connection RPCs: the Teams and WhatsApp messaging
 * connections as the Settings page reads and edits them.
 *
 * The Teams/WhatsApp handlers (`messaging/teams-messaging-handler.ts`,
 * `whatsapp-messaging-handler.ts`, and the IC3 own-commands and reactions
 * status routes) register into a private route table that is never on the
 * HTTP router; these RPCs run them in process, so validation and error
 * answers stay as they were.
 */

import { create, type JsonObject } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    ChannelBindingSchema, MessagingGroupSchema, MessagingProvider, type ChannelBinding, type MessagingService,
} from '@plusplusoneplusplus/coc-api';
import { createInProcessRoutes, dispatchInProcess } from './in-process-routes';
import type { Route } from '../types';

export type MessagingConnectionRpcs = Pick<ServiceImpl<typeof MessagingService>,
    'getMessagingConnection' | 'updateMessagingConnection' | 'startMessagingSignIn' | 'listMessagingConnectionAttempts'
    | 'getMessagingConnectionAttempt' | 'listMessagingGroups' | 'createMessagingGroup' | 'getChannelBinding'
    | 'listChannelBindingChats' | 'updateChannelBinding'>;

/** A JSON object (google.protobuf.Struct), dropping undefined fields. */
const struct = (value: unknown): JsonObject => (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : {}) as JsonObject;

function base(provider: MessagingProvider): string {
    if (provider === MessagingProvider.TEAMS) {return '/api/messaging/teams';}
    if (provider === MessagingProvider.WHATSAPP) {return '/api/messaging/whatsapp';}
    throw new ConnectError('provider is required', Code.InvalidArgument);
}

function teamsOnly(provider: MessagingProvider): void {
    if (provider !== MessagingProvider.TEAMS) {throw new ConnectError('only Teams has this', Code.InvalidArgument);}
}

const binding = (b: { workspaceId: string; processId: string; title?: string }): ChannelBinding =>
    create(ChannelBindingSchema, { repoId: b.workspaceId, chatId: b.processId, title: b.title ?? '' });

/** Connection RPCs over the private messaging route table. */
export function createMessagingConnectionRpcs(routes: readonly Route[] = []): MessagingConnectionRpcs {
    const api = createInProcessRoutes(routes);
    /** An optional status route: absent or failing = unset. */
    const optional = async (path: string) => {
        const answer = await dispatchInProcess(routes, 'GET', path);
        return answer.status < 400 ? struct(answer.body) : undefined;
    };

    return {
        async getMessagingConnection(req) {
            const root = base(req.provider);
            const status = await api.json('GET', `${root}/status`);
            if (req.provider !== MessagingProvider.TEAMS) {return { status: struct(status) };}
            return {
                status: struct(status),
                ic3OwnCommands: await optional(`${root}/ic3-own-commands/status`),
                reactions: await optional(`${root}/reactions/status`),
            };
        },

        async updateMessagingConnection(req) {
            const root = base(req.provider);
            const config: JsonObject = req.config ?? {};
            let status: unknown;
            if (Object.keys(config).length > 0) {
                status = await api.json('POST', `${root}/config`, config);
            }
            if (req.reconnect) {
                const answer = await api.json<{ status?: unknown }>('POST', `${root}/reconnect`,
                    req.provider === MessagingProvider.WHATSAPP ? (req.repair ? { repair: true } : {}) : {});
                status = answer.status;
            }
            if (status === undefined && Object.keys(config).length === 0) {
                throw new ConnectError('Provide config fields or reconnect', Code.InvalidArgument);
            }
            // WhatsApp's config write answers { ok }, so read the status after it.
            if (!status || (status as { ok?: unknown }).ok === true) {status = await api.json('GET', `${root}/status`);}
            return { status: struct(status) };
        },

        async startMessagingSignIn(req) {
            teamsOnly(req.provider);
            return { signIn: struct(await api.json('POST', '/api/messaging/teams/auth/start', {})) };
        },

        async listMessagingConnectionAttempts(req) {
            teamsOnly(req.provider);
            const page = await api.json<{ attempts: unknown[]; total: number; nextOffset: number | null }>(
                'GET', `/api/messaging/teams/attempts?offset=${Math.max(0, req.offset)}&limit=${req.limit > 0 ? req.limit : 20}`);
            return { attempts: page.attempts.map(struct), total: page.total, nextOffset: page.nextOffset ?? -1 };
        },

        async getMessagingConnectionAttempt(req) {
            teamsOnly(req.provider);
            const answer = await api.json<{ attempt: unknown }>('GET', `/api/messaging/teams/attempts/${encodeURIComponent(req.id)}`);
            return { attempt: struct(answer.attempt) };
        },

        async listMessagingGroups(req) {
            if (req.provider !== MessagingProvider.WHATSAPP) {throw new ConnectError('only WhatsApp has groups', Code.InvalidArgument);}
            const answer = await api.json<{ groups: Array<{ jid: string; name: string }> }>('GET', '/api/messaging/whatsapp/groups');
            return { groups: answer.groups.map(g => create(MessagingGroupSchema, { id: g.jid, name: g.name })) };
        },

        async createMessagingGroup(req) {
            if (req.provider !== MessagingProvider.WHATSAPP) {throw new ConnectError('only WhatsApp has groups', Code.InvalidArgument);}
            const g = await api.json<{ jid: string; name: string }>('POST', '/api/messaging/whatsapp/groups', { name: req.name });
            return { group: create(MessagingGroupSchema, { id: g.jid, name: g.name }) };
        },

        async getChannelBinding() {
            const answer = await api.json<{ binding: { workspaceId: string; processId: string; title: string } | null; unavailable: boolean }>(
                'GET', '/api/messaging/teams/channel-binding');
            return { ...(answer.binding ? { binding: binding(answer.binding) } : {}), unavailable: answer.unavailable };
        },

        async listChannelBindingChats(req) {
            const answer = await api.json<{ sentinels: Array<{ id: string; title: string }>; nextOffset: number | null }>(
                'GET', `/api/messaging/teams/channel-binding/sentinels?workspaceId=${encodeURIComponent(req.repoId)}&offset=${Math.max(0, req.offset)}`);
            return {
                chats: answer.sentinels.map(s => binding({ workspaceId: req.repoId, processId: s.id, title: s.title })),
                nextOffset: answer.nextOffset ?? -1,
            };
        },

        async updateChannelBinding(req) {
            const expectedBinding = req.expectUnbound ? null
                : req.expected ? { workspaceId: req.expected.repoId, processId: req.expected.chatId } : undefined;
            const answer = await api.json<{ workspaceId: string; processId: string }>('POST', '/api/messaging/teams/channel-binding', {
                workspaceId: req.binding?.repoId, processId: req.binding?.chatId,
                ...(expectedBinding !== undefined ? { expectedBinding } : {}),
            });
            return { binding: binding(answer) };
        },
    };
}
