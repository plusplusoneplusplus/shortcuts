import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createExecutionServer } from '../../src/server/index';
import * as phoneGate from '../../src/server/phone-gate';
import * as rpcServices from '../../src/server/rpc/register-services';

describe('Dev Tunnel phone port configuration', () => {
    it.each([undefined, true, false])('uses the startup configuration (%s) for pairing and listener setup', async enabled => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-phone-port-config-'));
        const ensure = vi.fn(async () => 5001);
        const close = vi.fn(async () => {});
        const createPort = vi.spyOn(phoneGate, 'createTunnelPhonePort').mockReturnValue({ ensure, close, listening: () => true });
        vi.spyOn(phoneGate, 'hasTunnelPhones').mockReturnValue(true);
        const register = vi.spyOn(rpcServices, 'registerRpcServices');
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        let server: Awaited<ReturnType<typeof createExecutionServer>> | undefined;
        try {
            server = await createExecutionServer({
                port: 0, host: '127.0.0.1', dataDir, store,
                fileConfig: { serve: { devTunnelPhonePortEnabled: enabled } },
            });
            const devices = register.mock.calls[0][1].devices;
            if (enabled === false) {
                expect(devices?.tunnelPhonePort).toBeUndefined();
                expect(createPort).not.toHaveBeenCalled();
                expect(ensure).not.toHaveBeenCalled();
            } else {
                expect(createPort).toHaveBeenCalledOnce();
                expect(ensure).toHaveBeenCalledOnce(); // Reopen the port for previously paired phones.
                expect(await devices?.tunnelPhonePort?.ensure()).toBe(5001);
            }
        } finally {
            try {
                await server?.close();
            } finally {
                store.close();
                vi.restoreAllMocks();
                fs.rmSync(dataDir, { recursive: true, force: true });
            }
        }
    });
});
