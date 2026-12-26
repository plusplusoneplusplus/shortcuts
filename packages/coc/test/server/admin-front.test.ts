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
                closeCanvases: async () => { steps.push('close'); return async () => { steps.push('open'); }; },
                resetQueue: vi.fn(async () => { steps.push('reset'); }),
                restoreQueue: vi.fn(),
            },
        },
    });
    const ask = (name: string, body: Record<string, unknown> = {}) => queries![name](body, new AbortController().signal);
    return { steps, ask };
}

describe('what coc-server asks of this server around a wipe and a restart', () => {
    it('tells the pages about a wipe, and keeps the queue', async () => {
        const { steps, ask } = setup();
        await ask('wipe-end', { wiped: true });
        expect(steps).toEqual(['processes-cleared', 'data-wiped']);
    });

    it('announces nothing after a failed wipe', async () => {
        const { steps, ask } = setup();
        await ask('wipe-end', { wiped: false });
        expect(steps).toEqual([]);
    });

    it('restarts', async () => {
        const { steps, ask } = setup();
        expect(await ask('restart')).toEqual({});
        expect(steps).toEqual(['restart']);
    });
});
