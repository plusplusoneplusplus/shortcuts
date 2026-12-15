/**
 * Container sessions (served as ServerService.ListContainerSessions,
 * CreateContainerSession, GetContainerSession, SendContainerSessionMessage,
 * UpdateContainerSession and DeleteContainerSession).
 */

import { randomBytes } from 'crypto';
import type { ContainerSessionStore } from './container-session-store';
import type { RoutingClassifierDeps } from './routing-classifier';
import type { ContainerAgentInfo, ContainerSession, ContainerSessionTurn, RoutingDecision } from './container-session-types';
import { classifyRouting } from './routing-classifier';

// ============================================================================
// Types
// ============================================================================

export interface ContainerSessionRouteOptions {
    store: ContainerSessionStore;
    classifierDeps: RoutingClassifierDeps;
    /** Returns available agents and their workspaces for routing. */
    getAgents: () => Promise<ContainerAgentInfo[]>;
    /** Forwards a message to a specific agent's queue. Returns downstream process ID. */
    forwardMessage: (agentId: string, workspaceId: string, message: string, existingProcessId?: string | null) => Promise<string>;
}

// ============================================================================
// Operations (served as ServerService container session RPCs)
// ============================================================================

/** A refusal with the HTTP-style status the RPC maps to a Connect code. */
export class ContainerSessionError extends Error {
    constructor(readonly status: 400 | 404 | 409, message: string) { super(message); }
}

export interface ContainerSessionOps {
    list(limit?: number, offset?: number): ContainerSession[];
    create(): ContainerSession;
    get(id: string): ContainerSession;
    /** Route a message, forward it to the chosen agent and record the turn. */
    send(id: string, content: string): Promise<{ turn: ContainerSessionTurn; routing: RoutingDecision; downstreamProcessId: string }>;
    /** Set (both ids) or clear the routing override. */
    setRoutingOverride(id: string, override: { agentId: string; workspaceId: string } | null): ContainerSession;
    delete(id: string): void;
}

export function createContainerSessionOps(options: ContainerSessionRouteOptions): ContainerSessionOps {
    const { store, classifierDeps, getAgents, forwardMessage } = options;
    const get = (id: string) => {
        const session = store.get(id);
        if (!session) throw new ContainerSessionError(404, 'Session not found');
        return session;
    };
    return {
        list: (limit = 50, offset = 0) => store.list(limit, offset),
        create: () => store.create(`csess_${randomBytes(8).toString('hex')}`),
        get,
        async send(id, content) {
            const session = get(id);
            if (session.status === 'closed') throw new ContainerSessionError(409, 'Session is closed');
            if (!content || typeof content !== 'string' || !content.trim()) throw new ContainerSessionError(400, 'content is required');

            const agents = await getAgents();
            const routing: RoutingDecision = await classifyRouting(
                { agents, history: session.turns, message: content, override: session.routingOverride },
                classifierDeps,
            );
            // Reuse the downstream process for this agent:workspace when there is one.
            const existingProcessId = findExistingDownstreamProcess(session.turns, routing);
            const downstreamProcessId = await forwardMessage(routing.agentId, routing.workspaceId, content, existingProcessId);

            const turn: ContainerSessionTurn = {
                index: session.turns.length, role: 'user', content, routing, downstreamProcessId, timestamp: new Date().toISOString(),
            };
            store.addTurn(id, turn);
            return { turn, routing, downstreamProcessId };
        },
        setRoutingOverride(id, override) {
            get(id);
            store.setRoutingOverride(id, override);
            return get(id);
        },
        delete(id) {
            if (!store.delete(id)) throw new ContainerSessionError(404, 'Session not found');
        },
    };
}

// ============================================================================
// Helpers
// ============================================================================

function findExistingDownstreamProcess(
    turns: Array<{ routing: RoutingDecision; downstreamProcessId: string | null }>,
    routing: RoutingDecision,
): string | null {
    for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i];
        if (t.routing.agentId === routing.agentId && t.routing.workspaceId === routing.workspaceId && t.downstreamProcessId) {
            return t.downstreamProcessId;
        }
    }
    return null;
}
