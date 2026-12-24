import { describe, expect, it, vi } from 'vitest';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { adminFrontRegistration } from '../../src/server/admin/admin-front';

/** The steps in the order they happened. */
function setup() {
    const steps: string[] = [];
    const store = { onProcessChange: (event: { type: string }) => steps.push(event.type) } as unknown as ProcessStore;
    const { queries } = adminFrontRegistration({
        dataDir: '/data', store,
        admin: {
            broadcast: event => { steps.push(String(event.type)); },
            restart: () => { steps.push('restart'); },
            importSteps: {
                closeCanvases: async () => { steps.push('close'); return () => { steps.push('open'); }; },
                resetQueue: vi.fn(async () => { steps.push('reset'); }),
                restoreQueue: vi.fn(),
            },
        },
    });
    const ask = (name: string, body: Record<string, unknown> = {}) => queries![name](body, new AbortController().signal);
    return { steps, ask };
}

describe('what coc-server asks of this server around a wipe and a restart', () => {
    it('keeps the canvases closed during a wipe, leaves the queue, then tells the pages', async () => {
        const { steps, ask } = setup();
        await ask('wipe-begin');
        expect(steps).toEqual(['close']);
        await ask('wipe-end', { wiped: true });
        expect(steps).toEqual(['close', 'open', 'processes-cleared', 'data-wiped']);
    });

    it('opens the canvases again after a failed wipe, and announces nothing', async () => {
        const { steps, ask } = setup();
        await ask('wipe-begin');
        await ask('wipe-end', { wiped: false });
        expect(steps).toEqual(['close', 'open']);
    });

    it('restarts', async () => {
        const { steps, ask } = setup();
        expect(await ask('restart')).toEqual({});
        expect(steps).toEqual(['restart']);
    });
});
