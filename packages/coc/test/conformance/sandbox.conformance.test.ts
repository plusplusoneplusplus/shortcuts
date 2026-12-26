import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { SandboxService, SandboxState } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { expectCode, itUnlessGap } from './helpers';

describe.each(conformanceTargets())('SandboxService ($name)', (factory) => {
    const onServer = itUnlessGap(factory, 'sandboxes');
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    onServer('answers capacity and lists sandboxes', async () => {
        const client = t.client(SandboxService);
        const capacity = await client.getSandboxCapacity({});
        expect(capacity.max).toBeGreaterThan(0);
        expect(Array.isArray((await client.listSandboxes({})).sandboxes)).toBe(true);
    });

    onServer('refuses a malformed sandbox id', async () => {
        const client = t.client(SandboxService);
        await expectCode(client.updateSandbox({ sandbox: { id: '../x', state: SandboxState.READY }, updateMask: { paths: ['state'] } }), Code.InvalidArgument);
        await expectCode(client.updateSandbox({ sandbox: { id: '../x', state: SandboxState.PARKED }, updateMask: { paths: ['state'] } }), Code.InvalidArgument);
        await expectCode(client.deleteSandbox({ id: '../x' }), Code.InvalidArgument);
    });

    onServer('needs a project for sandbox threads', async () => {
        const client = t.client(SandboxService);
        await expectCode(client.listSandboxThreads({ projectId: '' }), Code.InvalidArgument);
        await expectCode(client.createSandboxThread({ projectId: '', content: 'go' }), Code.InvalidArgument);
    });
});
