/**
 * The Teams and WhatsApp messaging connections over MessagingService
 * (Get/UpdateMessagingConnection, StartMessagingSignIn, connection
 * attempts, WhatsApp groups, Teams channel binding).
 *
 * The Settings cards were written against `/api/messaging/{teams,whatsapp}/*`
 * fetches; `messagingFetch(target)` keeps that fetch shape (same URLs,
 * Responses with the same JSON and HTTP statuses) and answers each request
 * from the RPCs.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import type { JsonObject } from '@bufbuild/protobuf';
import { MessagingProvider, MessagingService } from '@plusplusoneplusplus/coc-api';
import { createRpcClient } from './rpc';

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const HTTP_STATUS: Partial<Record<Code, number>> = {
    [Code.NotFound]: 404, [Code.InvalidArgument]: 400, [Code.FailedPrecondition]: 409, [Code.Aborted]: 409,
    [Code.Unavailable]: 503, [Code.PermissionDenied]: 403, [Code.Unimplemented]: 501,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function bodyOf(init?: RequestInit): Record<string, unknown> {
    if (typeof init?.body !== 'string' || !init.body) {return {};}
    try {
        const parsed = JSON.parse(init.body) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
        return {};
    }
}

const binding = (b: { repoId: string; chatId: string; title: string }) => ({ workspaceId: b.repoId, processId: b.chatId, title: b.title });

/**
 * A fetch for `/messaging/teams/*` and `/messaging/whatsapp/*` URLs under
 * `target.apiBase`, answered over MessagingService on that server.
 */
export function messagingFetch(target: { apiBase: string; fetch?: FetchLike }): FetchLike {
    const rpc = createRpcClient(MessagingService, target);
    return async (url, init) => {
        const parsed = new URL(url, 'http://localhost');
        const method = (init?.method ?? 'GET').toUpperCase();
        const match = parsed.pathname.match(/\/messaging\/(teams|whatsapp)(\/.*)$/);
        if (!match) {return json({ error: `Not a messaging connection URL: ${url}` }, 404);}
        const provider = match[1] === 'teams' ? MessagingProvider.TEAMS : MessagingProvider.WHATSAPP;
        const route = `${method} ${match[1]}${match[2]}`;
        const q = parsed.searchParams;
        const body = bodyOf(init);
        const options = { signal: init?.signal ?? undefined };
        try {
            switch (route) {
                case 'GET teams/status':
                case 'GET whatsapp/status':
                    return json((await rpc.getMessagingConnection({ provider }, options)).status ?? {});
                case 'GET teams/ic3-own-commands/status':
                case 'GET teams/reactions/status': {
                    const answer = await rpc.getMessagingConnection({ provider }, options);
                    const part = route.includes('ic3') ? answer.ic3OwnCommands : answer.reactions;
                    return part ? json(part) : json({ error: 'Unavailable' }, 404);
                }
                case 'POST teams/config':
                case 'POST whatsapp/config': {
                    const answer = await rpc.updateMessagingConnection({ provider, config: body as JsonObject }, options);
                    return json(provider === MessagingProvider.WHATSAPP ? { ok: true } : answer.status ?? {});
                }
                case 'POST teams/reconnect':
                case 'POST whatsapp/reconnect': {
                    const answer = await rpc.updateMessagingConnection({ provider, reconnect: true, repair: body.repair === true }, options);
                    return json({ ok: true, status: answer.status ?? {} });
                }
                case 'POST teams/auth/start':
                    return json((await rpc.startMessagingSignIn({ provider }, options)).signIn ?? {});
                case 'GET teams/attempts': {
                    const answer = await rpc.listMessagingConnectionAttempts({
                        provider, offset: Number(q.get('offset') ?? 0), limit: Number(q.get('limit') ?? 20),
                    }, options);
                    return json({ attempts: answer.attempts, total: answer.total, nextOffset: answer.nextOffset >= 0 ? answer.nextOffset : null });
                }
                case 'GET whatsapp/groups':
                    return json({ groups: (await rpc.listMessagingGroups({ provider }, options)).groups.map(g => ({ jid: g.id, name: g.name })) });
                case 'POST whatsapp/groups': {
                    const group = (await rpc.createMessagingGroup({ provider, name: typeof body.name === 'string' ? body.name : '' }, options)).group;
                    return json({ jid: group?.id ?? '', name: group?.name ?? '' }, 201);
                }
                case 'GET teams/channel-binding': {
                    const answer = await rpc.getChannelBinding({}, options);
                    return json({ binding: answer.binding ? binding(answer.binding) : null, unavailable: answer.unavailable });
                }
                case 'POST teams/channel-binding': {
                    const expected = body.expectedBinding as { workspaceId?: string; processId?: string } | null | undefined;
                    const answer = await rpc.updateChannelBinding({
                        binding: { repoId: String(body.workspaceId ?? ''), chatId: String(body.processId ?? '') },
                        ...(expected === null ? { expectUnbound: true } : expected ? { expected: { repoId: expected.workspaceId ?? '', chatId: expected.processId ?? '' } } : {}),
                    }, options);
                    return json({ workspaceId: answer.binding?.repoId ?? '', processId: answer.binding?.chatId ?? '' });
                }
                case 'GET teams/channel-binding/sentinels': {
                    const answer = await rpc.listChannelBindingChats({ repoId: q.get('workspaceId') ?? '', offset: Number(q.get('offset') ?? 0) }, options);
                    return json({ sentinels: answer.chats.map(c => ({ id: c.chatId, title: c.title })), nextOffset: answer.nextOffset >= 0 ? answer.nextOffset : null });
                }
                default: {
                    const attempt = route.match(/^GET teams\/attempts\/([^/]+)$/);
                    if (attempt) {
                        return json({ attempt: (await rpc.getMessagingConnectionAttempt({ provider, id: decodeURIComponent(attempt[1]) }, options)).attempt ?? {} });
                    }
                    return json({ error: `No messaging route for ${method} ${parsed.pathname}` }, 404);
                }
            }
        } catch (error) {
            if (init?.signal?.aborted) {throw error;}
            const ce = ConnectError.from(error);
            return json({ error: ce.rawMessage }, HTTP_STATUS[ce.code] ?? 500);
        }
    };
}
