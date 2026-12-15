/**
 * This server's link to a CoC container: status and config, connect and
 * disconnect (served as ServerService.GetContainerLink / UpdateContainerLink).
 */

import type { ContainerLinkClient, ContainerLinkStatus } from './container-client';

export interface ContainerLinkStatusResponse {
    status: ContainerLinkStatus;
    containerUrl: string | null;
    agentId: string | null;
    agentName: string | null;
}

export interface ContainerLinkUpdateRequest {
    containerUrl?: string | null;
    agentName?: string;
}

export interface ContainerLinkRouteContext {
    getContainerLink: () => ContainerLinkClient | undefined;
    setContainerLink: (url: string, agentName?: string) => void;
    clearContainerLink: () => void;
    getContainerUrl: () => string | undefined;
    getAgentName: () => string | undefined;
}

export interface ContainerLinkOps {
    get(): ContainerLinkStatusResponse;
    /** Connect to `containerUrl`, or disconnect when it is empty or null. */
    update(request: ContainerLinkUpdateRequest): ContainerLinkStatusResponse;
}

/** Served as ServerService.GetContainerLink / UpdateContainerLink. */
export function createContainerLinkOps(ctx: ContainerLinkRouteContext): ContainerLinkOps {
    const current = (): ContainerLinkStatusResponse => {
        const link = ctx.getContainerLink();
        return {
            status: link?.status ?? 'disconnected',
            containerUrl: ctx.getContainerUrl() ?? null,
            agentId: link?.assignedAgentId ?? null,
            agentName: ctx.getAgentName() ?? null,
        };
    };
    return {
        get: current,
        update(body) {
            if (body.containerUrl === null || body.containerUrl === '' || body.containerUrl === undefined) {
                ctx.clearContainerLink();
                return { status: 'disconnected', containerUrl: null, agentId: null, agentName: null };
            }
            ctx.setContainerLink(body.containerUrl, body.agentName);
            const link = ctx.getContainerLink();
            return {
                status: link?.status ?? 'connecting',
                containerUrl: body.containerUrl,
                agentId: link?.assignedAgentId ?? null,
                agentName: body.agentName ?? ctx.getAgentName() ?? null,
            };
        },
    };
}
