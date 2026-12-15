/**
 * The container link (Admin) and container sessions over ServerService,
 * answering the JSON shapes the old `/api/config/container` and
 * `/api/container/sessions` routes did. Connect errors throw as plain
 * `Error`s with the server's message.
 */

import { ConnectError } from '@connectrpc/connect';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { ContainerLinkStatus, ServerService, type ContainerLink, type ContainerSessionTurn } from '@plusplusoneplusplus/coc-api';
import { createRpcClient } from './rpc';

type RpcTarget = Parameters<typeof createRpcClient>[1];

export interface ContainerLinkJson {
    status: 'disconnected' | 'connecting' | 'connected' | 'registered';
    containerUrl: string | null;
    agentId: string | null;
    agentName: string | null;
}

export interface ContainerSessionTurnJson {
    index: number;
    role: 'user' | 'assistant';
    content: string;
    routing: { agentId: string; workspaceId: string; confidence: number; reason: string };
    downstreamProcessId: string | null;
    timestamp: string;
}

const STATUS: Record<ContainerLinkStatus, ContainerLinkJson['status']> = {
    [ContainerLinkStatus.UNSPECIFIED]: 'disconnected', [ContainerLinkStatus.DISCONNECTED]: 'disconnected',
    [ContainerLinkStatus.CONNECTING]: 'connecting', [ContainerLinkStatus.CONNECTED]: 'connected', [ContainerLinkStatus.REGISTERED]: 'registered',
};

const linkJson = (l: ContainerLink | undefined): ContainerLinkJson => ({
    status: l ? STATUS[l.status] : 'disconnected',
    containerUrl: l?.containerUrl || null, agentId: l?.agentId || null, agentName: l?.agentName || null,
});

const turnJson = (t: ContainerSessionTurn): ContainerSessionTurnJson => ({
    index: t.index, role: t.role === 'assistant' ? 'assistant' : 'user', content: t.content,
    routing: { agentId: t.routing?.agentId ?? '', workspaceId: t.routing?.repoId ?? '', confidence: t.routing?.confidence ?? 0, reason: t.routing?.reason ?? '' },
    downstreamProcessId: t.chatId || null,
    timestamp: t.createdAt ? timestampDate(t.createdAt).toISOString() : '',
});

async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

/** This server's link to a CoC container (Admin passes its `useAdminServer()` target). */
export function containerLinkApi(target?: RpcTarget) {
    const rpc = createRpcClient(ServerService, target);
    return {
        get: () => call(async () => linkJson((await rpc.getContainerLink({})).link)),
        /** Connect to a URL, or disconnect with null. */
        update: (containerUrl: string | null, agentName?: string) => call(async () =>
            linkJson((await rpc.updateContainerLink({ containerUrl: containerUrl ?? '', agentName: agentName ?? '' })).link)),
    };
}

/** Container sessions on the connected server. */
export function containerSessionsApi(target?: RpcTarget) {
    const rpc = createRpcClient(ServerService, target);
    return {
        create: () => call(async () => (await rpc.createContainerSession({})).session!.id),
        send: (id: string, content: string) => call(async () => turnJson((await rpc.sendContainerSessionMessage({ id, content })).turn!)),
    };
}
