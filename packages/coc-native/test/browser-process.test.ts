import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeBrowserProcess } from '../src/browser';

class HostError extends Error {
    constructor(readonly reason: string, message: string) { super(message); }
}

describe('shared native browser transport (real helper process)', () => {
    const transports: NativeBrowserProcess<HostError>[] = [];
    afterEach(async () => {
        for (const transport of transports.splice(0)) await transport.dispose();
    });

    function create() {
        const failure = vi.fn();
        const transport = new NativeBrowserProcess(
            () => process.execPath,
            path.join(__dirname, 'fixtures/browser-helper.cjs'),
            vi.fn(), failure,
            {
                name: 'Fixture',
                createError: (reason, message) => new HostError(reason, message),
                viewOps: ['evaluate', 'screenshot', 'wait'],
                captureOps: ['screenshot'],
                reasons: ['evaluation-failed'],
            },
        );
        transports.push(transport);
        return { transport, failure };
    }

    it('starts without Electron or the addon and preserves framed Unicode payloads', async () => {
        const { transport, failure } = create();
        await transport.request('open', { viewId: 'tab' });
        const expression = 'quoted "text"\n🦀';
        await expect(transport.request('evaluate', { viewId: 'tab', expression }))
            .resolves.toEqual({ viewId: 'tab', expression });
        expect(transport.running).toBe(true);
        await transport.dispose();
        expect(transport.running).toBe(false);
        expect(failure).not.toHaveBeenCalled();
    });

    it('uses the host error type and keeps evaluation failures local to the request', async () => {
        const { transport, failure } = create();
        await transport.request('open', { viewId: 'tab' });
        const evaluation = transport.request('evaluate', { viewId: 'tab', expression: 'throw' });
        await expect(evaluation).rejects.toBeInstanceOf(HostError);
        await expect(evaluation).rejects.toMatchObject({ reason: 'evaluation-failed' });
        await expect(transport.request('evaluate', { viewId: 'tab', expression: 'next' }))
            .resolves.toMatchObject({ expression: 'next' });
        expect(failure).not.toHaveBeenCalled();
    });

    it('rejects one closed view without cancelling another view', async () => {
        const { transport, failure } = create();
        await transport.request('open', { viewId: 'first' });
        const waiting = transport.request('wait', { viewId: 'first' });
        const rejected = expect(waiting).rejects.toMatchObject({ reason: 'not-found' });
        // rejectView must cover admission before request() yields to the pending map too.
        transport.rejectView('first');
        await rejected;
        await expect(transport.request('evaluate', { viewId: 'second', expression: 'alive' }))
            .resolves.toMatchObject({ expression: 'alive' });
        expect(failure).not.toHaveBeenCalled();
    });

    it('grants the larger result budget only to a correlated capture request', async () => {
        const { transport, failure } = create();
        await transport.request('open', { viewId: 'tab' });
        const result = await transport.request('screenshot', { viewId: 'tab', large: true });
        expect(result).toBe('🦀'.repeat(300_000));
        await expect(transport.request('evaluate', { viewId: 'tab', large: true }))
            .rejects.toMatchObject({ reason: 'invalid' });
        await expect(transport.request('evaluate', { viewId: 'tab', expression: 'after oversized' }))
            .resolves.toMatchObject({ expression: 'after oversized' });
        expect(failure).not.toHaveBeenCalled();
    });

    it('rejects malformed frames and requires an explicit restart after helper failure', async () => {
        const { transport, failure } = create();
        await transport.request('open', { viewId: 'tab' });
        await expect(transport.request('invalid-message'))
            .rejects.toMatchObject({ reason: 'runtime-crashed' });
        expect(failure).toHaveBeenCalledOnce();
        await expect(transport.request('evaluate', { viewId: 'tab' }))
            .rejects.toMatchObject({ reason: 'runtime-crashed' });
        await transport.request('open', { viewId: 'new' });
        expect(transport.running).toBe(true);
    });
});
