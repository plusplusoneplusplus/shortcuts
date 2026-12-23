import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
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

    // Fresh module state per test: the pid is captured once per process.
    async function setup(envPid: string | undefined, parentPid: number) {
        vi.resetModules();
        if (envPid === undefined) delete process.env.COC_SERVE_LOOP_PID;
        else process.env.COC_SERVE_LOOP_PID = envPid;
        vi.spyOn(process, 'ppid', 'get').mockReturnValue(parentPid);
        const { takeServeLoopPid } = await import('../../src/server/admin/serve-loop-pid');
        const { createAdminDataOps } = await import('../../src/server/admin/admin-data-ops');
        takeServeLoopPid();
        return createAdminDataOps({ store: {}, dataDir } as unknown as AdminRouteOptions);
    }

    it.skipIf(process.platform === 'win32')('signals a loop that is the direct parent, so it can build first', async () => {
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

        (await setup('4242', 4242)).restart();
        vi.advanceTimersByTime(1000);

        expect(kill).toHaveBeenCalledWith(4242, 'SIGUSR1');
        expect(exit).not.toHaveBeenCalled();
        expect(process.env.COC_SERVE_LOOP_PID).toBeUndefined();
    });

    it('exits with the restart code when the inherited pid is not the parent', async () => {
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

        (await setup('4242', 999)).restart();
        vi.advanceTimersByTime(1000);

        expect(kill).not.toHaveBeenCalled();
        expect(exit).toHaveBeenCalledWith(75);
        expect(process.env.COC_SERVE_LOOP_PID).toBeUndefined();
    });

    it.skipIf(process.platform === 'win32')('behind coc-server, signals the loop that `coc serve` checked', async () => {
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        process.env.COC_FRONT_SECRET = 'front-secret';
        process.env.COC_SERVE_LOOP_PID_VIA_FRONT = '4242';
        try {
            (await setup(undefined, 999)).restart();
            vi.advanceTimersByTime(1000);
        } finally {
            delete process.env.COC_FRONT_SECRET;
        }

        expect(kill).toHaveBeenCalledWith(4242, 'SIGUSR1');
        expect(exit).not.toHaveBeenCalled();
        expect(process.env.COC_SERVE_LOOP_PID_VIA_FRONT).toBeUndefined();
    });

    it('ignores a passed-on loop pid when not behind coc-server', async () => {
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        process.env.COC_SERVE_LOOP_PID_VIA_FRONT = '4242';

        (await setup(undefined, 999)).restart();
        vi.advanceTimersByTime(1000);

        expect(kill).not.toHaveBeenCalled();
        expect(exit).toHaveBeenCalledWith(75);
        expect(process.env.COC_SERVE_LOOP_PID_VIA_FRONT).toBeUndefined();
    });

    it('exits with the restart code when no loop manages the server', async () => {
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

        (await setup(undefined, 4242)).restart();
        vi.advanceTimersByTime(1000);

        expect(exit).toHaveBeenCalledWith(75);
    });

    it.skipIf(process.platform === 'win32')('exits with the restart code when the loop is gone', async () => {
        vi.spyOn(process, 'kill').mockImplementation(() => {
            throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
        });
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

        (await setup('4242', 4242)).restart();
        vi.advanceTimersByTime(1000);

        expect(exit).toHaveBeenCalledWith(75);
    });
});
