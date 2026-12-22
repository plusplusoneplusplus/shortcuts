import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createAdminDataOps } from '../../src/server/admin/admin-data-ops';
import type { AdminRouteOptions } from '../../src/server/admin/admin-route-types';

describe('admin restart under coc-serve-loop', () => {
    let dataDir: string;
    const originalPid = process.env.COC_SERVE_LOOP_PID;

    beforeEach(() => {
        vi.useFakeTimers();
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-restart-loop-'));
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        if (originalPid === undefined) delete process.env.COC_SERVE_LOOP_PID;
        else process.env.COC_SERVE_LOOP_PID = originalPid;
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const ops = () => createAdminDataOps({ store: {}, dataDir } as unknown as AdminRouteOptions);

    it.skipIf(process.platform === 'win32')('signals the loop instead of exiting, so the loop can build first', () => {
        process.env.COC_SERVE_LOOP_PID = '4242';
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

        ops().restart();
        vi.advanceTimersByTime(1000);

        expect(kill).toHaveBeenCalledWith(4242, 'SIGUSR1');
        expect(exit).not.toHaveBeenCalled();
    });

    it('exits with the restart code when no loop manages the server', () => {
        delete process.env.COC_SERVE_LOOP_PID;
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

        ops().restart();
        vi.advanceTimersByTime(1000);

        expect(exit).toHaveBeenCalledWith(75);
    });

    it.skipIf(process.platform === 'win32')('exits with the restart code when the loop is gone', () => {
        process.env.COC_SERVE_LOOP_PID = '4242';
        vi.spyOn(process, 'kill').mockImplementation(() => {
            throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
        });
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

        ops().restart();
        vi.advanceTimersByTime(1000);

        expect(exit).toHaveBeenCalledWith(75);
    });
});
