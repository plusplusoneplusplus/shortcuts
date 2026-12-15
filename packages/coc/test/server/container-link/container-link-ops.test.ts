/**
 * Tests for the container link ops and their ServerService RPCs
 * (GetContainerLink / UpdateContainerLink).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { ContainerLinkStatus } from '@plusplusoneplusplus/coc-api';
import { createContainerLinkOps, type ContainerLinkRouteContext } from '../../../src/server/container-link/container-link-ops';
import { createContainerMethods } from '../../../src/server/rpc/container-rpc';

describe('container link ops', () => {
    let ctx: ContainerLinkRouteContext;
    let mockLink: { status: string; assignedAgentId: string | null };

    beforeEach(() => {
        mockLink = { status: 'disconnected', assignedAgentId: null };
        ctx = {
            getContainerLink: () => mockLink as any,
            getContainerUrl: () => undefined,
            getAgentName: () => undefined,
            setContainerLink: vi.fn(),
            clearContainerLink: vi.fn(),
        };
    });

    it('get returns the current status', () => {
        expect(createContainerLinkOps(ctx).get()).toEqual({ status: 'disconnected', containerUrl: null, agentId: null, agentName: null });
    });

    it('get returns a connected link with its URL and agent', () => {
        mockLink.status = 'registered';
        mockLink.assignedAgentId = 'ag-1';
        ctx.getContainerUrl = () => 'http://container:5000';
        ctx.getAgentName = () => 'my-agent';
        expect(createContainerLinkOps(ctx).get()).toEqual({
            status: 'registered', containerUrl: 'http://container:5000', agentId: 'ag-1', agentName: 'my-agent',
        });
    });

    it('update with a URL connects', () => {
        const answer = createContainerLinkOps(ctx).update({ containerUrl: 'http://new:5000' });
        expect(ctx.setContainerLink).toHaveBeenCalledWith('http://new:5000', undefined);
        expect(answer.containerUrl).toBe('http://new:5000');
    });

    it.each([null, ''])('update with %j disconnects', containerUrl => {
        const answer = createContainerLinkOps(ctx).update({ containerUrl });
        expect(ctx.clearContainerLink).toHaveBeenCalled();
        expect(answer.status).toBe('disconnected');
    });
});

describe('container link RPCs', () => {
    const ctx = (): ContainerLinkRouteContext => ({
        getContainerLink: () => ({ status: 'registered', assignedAgentId: 'ag-1' }) as any,
        getContainerUrl: () => 'http://container:5000',
        getAgentName: () => 'my-agent',
        setContainerLink: vi.fn(),
        clearContainerLink: vi.fn(),
    });

    it('GetContainerLink maps the status enum', async () => {
        const methods = createContainerMethods({ link: createContainerLinkOps(ctx()) });
        const { link } = await (methods.getContainerLink as any)({});
        expect(link.status).toBe(ContainerLinkStatus.REGISTERED);
        expect(link.containerUrl).toBe('http://container:5000');
        expect(link.agentId).toBe('ag-1');
        expect(link.agentName).toBe('my-agent');
    });

    it('UpdateContainerLink refuses a malformed URL and clears on empty', async () => {
        const link = ctx();
        const methods = createContainerMethods({ link: createContainerLinkOps(link) });
        await expect((methods.updateContainerLink as any)({ containerUrl: 'not a url', agentName: '' }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        expect(link.setContainerLink).not.toHaveBeenCalled();
        await (methods.updateContainerLink as any)({ containerUrl: '', agentName: '' });
        expect(link.clearContainerLink).toHaveBeenCalled();
    });

    it('answers Unavailable without a link or with container sessions off', async () => {
        const methods = createContainerMethods({ sessions: () => undefined });
        await expect((methods.getContainerLink as any)({})).rejects.toBeInstanceOf(ConnectError);
        await expect((methods.createContainerSession as any)({})).rejects.toMatchObject({ code: Code.Unavailable });
    });
});
