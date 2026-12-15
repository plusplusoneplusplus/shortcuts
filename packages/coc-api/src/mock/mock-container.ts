import { clone, create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    ContainerLinkSchema, ContainerLinkStatus, ContainerRoutingSchema, ContainerSessionSchema, ContainerSessionTurnSchema,
    type ContainerLink, type ContainerSession, type ServerService,
} from '../gen/coc/v1/server_pb';

type ContainerMethods = Pick<ServiceImpl<typeof ServerService>,
    'getContainerLink' | 'updateContainerLink' | 'listContainerSessions' | 'createContainerSession' | 'getContainerSession'
    | 'sendContainerSessionMessage' | 'updateContainerSession' | 'deleteContainerSession'>;

/** The mock's container link and container sessions, in memory. Messages route to the first mock repo. */
export function createMockContainerMethods(): ContainerMethods {
    let link: ContainerLink = create(ContainerLinkSchema, { status: ContainerLinkStatus.DISCONNECTED });
    const sessions: ContainerSession[] = [];
    let next = 1;
    const find = (id: string) => {
        const found = sessions.find(s => s.id === id);
        if (!found) {throw new ConnectError('Session not found', Code.NotFound);}
        return found;
    };
    return {
        getContainerLink: () => ({ link: clone(ContainerLinkSchema, link) }),
        updateContainerLink: (req) => {
            if (!req.containerUrl) {link = create(ContainerLinkSchema, { status: ContainerLinkStatus.DISCONNECTED });}
            else {
                try { new URL(req.containerUrl); } catch { throw new ConnectError('container_url must be a URL', Code.InvalidArgument); }
                link = create(ContainerLinkSchema, {
                    status: ContainerLinkStatus.CONNECTING, containerUrl: req.containerUrl, agentName: req.agentName || link.agentName,
                });
            }
            return { link: clone(ContainerLinkSchema, link) };
        },
        listContainerSessions: (req) => ({
            sessions: sessions.slice(req.offset, req.offset + (req.pageSize || 50)).map(s => clone(ContainerSessionSchema, s)),
        }),
        createContainerSession: () => {
            const now = timestampFromDate(new Date());
            const session = create(ContainerSessionSchema, { id: `csess_mock${next++}`, createdAt: now, updatedAt: now });
            sessions.unshift(session);
            return { session: clone(ContainerSessionSchema, session) };
        },
        getContainerSession: (req) => ({ session: clone(ContainerSessionSchema, find(req.id)) }),
        sendContainerSessionMessage: (req) => {
            const session = find(req.id);
            if (session.closed) {throw new ConnectError('Session is closed', Code.FailedPrecondition);}
            if (!req.content.trim()) {throw new ConnectError('content is required', Code.InvalidArgument);}
            const routing = session.routingOverride ?? create(ContainerRoutingSchema, { agentId: 'repo-1', repoId: 'repo-1', confidence: 0.5, reason: 'mock' });
            const turn = create(ContainerSessionTurnSchema, {
                index: session.turns.length, role: 'user', content: req.content, routing, chatId: `chat-${session.id}`, createdAt: timestampFromDate(new Date()),
            });
            session.turns.push(turn);
            session.updatedAt = turn.createdAt;
            return { turn: clone(ContainerSessionTurnSchema, turn) };
        },
        updateContainerSession: (req) => {
            const session = find(req.id);
            session.routingOverride = req.routingOverride?.agentId && req.routingOverride.repoId
                ? create(ContainerRoutingSchema, { agentId: req.routingOverride.agentId, repoId: req.routingOverride.repoId, confidence: 1, reason: 'override' })
                : undefined;
            return { session: clone(ContainerSessionSchema, session) };
        },
        deleteContainerSession: (req) => {
            sessions.splice(sessions.indexOf(find(req.id)), 1);
            return {};
        },
    };
}
