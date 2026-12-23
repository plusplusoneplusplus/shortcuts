import { PassThrough } from 'stream';
import { describe, expect, it, vi } from 'vitest';
import { createFrontSockets } from '../../../src/server/shared/front-sockets';

describe('sockets that coc-server serves', () => {
    it('hands sockets on and ends them when the server closes', async () => {
        const upgrade = vi.fn();
        const sockets = createFrontSockets('terminal', { upgrade });
        const [gone, open] = [new PassThrough(), new PassThrough()];
        const head = Buffer.alloc(0);
        for (const socket of [gone, open]) {sockets.handleUpgrade({} as never, socket, head);}
        expect(upgrade).toHaveBeenLastCalledWith('terminal', {}, open, head);
        gone.destroy();
        sockets.closeAll();
        expect(open.destroyed).toBe(true);
    });
});
