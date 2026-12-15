import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { SandboxService } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { expectCode } from './helpers';

describe.each(conformanceTargets())('SandboxService ($name)', (factory) => {
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    it('answers capacity and lists sandboxes', async () => {
        const client = t.client(SandboxService);
        const capacity = await client.getSandboxCapacity({});
        expect(capacity.max).toBeGreaterThan(0);
        expect(Array.isArray((await client.listSandboxes({})).sandboxes)).toBe(true);
    });

    it('refuses a malformed sandbox id', async () => {
        const client = t.client(SandboxService);
        await expectCode(client.restoreSandbox({ id: '../x' }), Code.InvalidArgument);
        await expectCode(client.parkSandbox({ id: '../x' }), Code.InvalidArgument);
        await expectCode(client.deleteSandbox({ id: '../x' }), Code.InvalidArgument);
    });

    it('needs a project for sandbox threads', async () => {
        const client = t.client(SandboxService);
        await expectCode(client.listSandboxThreads({ projectId: '' }), Code.InvalidArgument);
        await expectCode(client.createSandboxThread({ projectId: '', content: 'go' }), Code.InvalidArgument);
    });
});
