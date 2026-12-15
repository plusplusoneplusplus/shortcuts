import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    ContainerLinkSchema, ContainerLinkStatus, ContainerRoutingSchema, ContainerSessionSchema, ContainerSessionTurnSchema,
    type ContainerRouting, type ServerService,
} from '@plusplusoneplusplus/coc-api';
import type { ContainerLinkOps, ContainerLinkStatusResponse } from '../container-link/container-link-ops';
import { ContainerSessionError, type ContainerSessionOps } from '../container-sessions/container-session-ops';
import type { ContainerSession, ContainerSessionTurn, RoutingDecision } from '../container-sessions/container-session-types';

type ContainerMethods = Pick<ServiceImpl<typeof ServerService>,
    'getContainerLink' | 'updateContainerLink' | 'listContainerSessions' | 'createContainerSession' | 'getContainerSession'
    | 'sendContainerSessionMessage' | 'updateContainerSession' | 'deleteContainerSession'>;

const LINK_STATUS: Record<ContainerLinkStatusResponse['status'], ContainerLinkStatus> = {
    disconnected: ContainerLinkStatus.DISCONNECTED, connecting: ContainerLinkStatus.CONNECTING,
    connected: ContainerLinkStatus.CONNECTED, registered: ContainerLinkStatus.REGISTERED,
};
const CODE: Record<ContainerSessionError['status'], Code> = { 400: Code.InvalidArgument, 404: Code.NotFound, 409: Code.FailedPrecondition };

const time = (iso: string) => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? timestampFromDate(new Date(ms)) : undefined;
};

const linkMessage = (l: ContainerLinkStatusResponse) => create(ContainerLinkSchema, {
    status: LINK_STATUS[l.status] ?? ContainerLinkStatus.UNSPECIFIED, containerUrl: l.containerUrl ?? '', agentId: l.agentId ?? '', agentName: l.agentName ?? '',
});

const routingMessage = (r: RoutingDecision): ContainerRouting =>
    create(ContainerRoutingSchema, { agentId: r.agentId, repoId: r.workspaceId, confidence: r.confidence, reason: r.reason });

const turnMessage = (t: ContainerSessionTurn) => create(ContainerSessionTurnSchema, {
    index: t.index, role: t.role, content: t.content, routing: routingMessage(t.routing), chatId: t.downstreamProcessId ?? '', createdAt: time(t.timestamp),
});

const sessionMessage = (s: ContainerSession) => create(ContainerSessionSchema, {
    id: s.id, closed: s.status === 'closed',
    routingOverride: s.routingOverride ? create(ContainerRoutingSchema, { agentId: s.routingOverride.agentId, repoId: s.routingOverride.workspaceId, confidence: 1 }) : undefined,
    createdAt: time(s.createdAt), updatedAt: time(s.updatedAt), turns: s.turns.map(turnMessage),
});

/** ServerService's container link and container session RPCs. */
export function createContainerMethods(deps: { link?: ContainerLinkOps; sessions?: () => ContainerSessionOps | undefined }): ContainerMethods {
    const link = () => {
        if (!deps.link) {throw new ConnectError('Container link is unavailable on this server', Code.Unavailable);}
        return deps.link;
    };
    const sessions = () => {
        const ops = deps.sessions?.();
        if (!ops) {throw new ConnectError('Container sessions are off (containerDefaultAgent.enabled)', Code.Unavailable);}
        return ops;
    };
    const run = async <T>(work: () => T | Promise<T>): Promise<T> => {
        try {
            return await work();
        } catch (error) {
            if (error instanceof ConnectError) {throw error;}
            if (error instanceof ContainerSessionError) {throw new ConnectError(error.message, CODE[error.status]);}
            throw new ConnectError(error instanceof Error ? error.message : String(error), Code.Internal);
        }
    };
    return {
        getContainerLink: () => run(() => ({ link: linkMessage(link().get()) })),
        updateContainerLink: req => run(() => {
            if (req.containerUrl) {
                try { new URL(req.containerUrl); } catch { throw new ConnectError('container_url must be a URL', Code.InvalidArgument); }
            }
            return { link: linkMessage(link().update({ containerUrl: req.containerUrl || null, ...(req.agentName ? { agentName: req.agentName } : {}) })) };
        }),
        listContainerSessions: req => run(() => ({ sessions: sessions().list(req.pageSize || 50, req.offset).map(sessionMessage) })),
        createContainerSession: () => run(() => ({ session: sessionMessage(sessions().create()) })),
        getContainerSession: req => run(() => ({ session: sessionMessage(sessions().get(req.id)) })),
        sendContainerSessionMessage: req => run(async () => ({ turn: turnMessage((await sessions().send(req.id, req.content)).turn) })),
        updateContainerSession: req => run(() => {
            const o = req.routingOverride;
            return { session: sessionMessage(sessions().setRoutingOverride(req.id, o?.agentId && o.repoId ? { agentId: o.agentId, workspaceId: o.repoId } : null)) };
        }),
        deleteContainerSession: req => run(() => { sessions().delete(req.id); return {}; }),
    };
}
