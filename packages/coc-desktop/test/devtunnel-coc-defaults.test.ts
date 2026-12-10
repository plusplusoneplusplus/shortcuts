import { describe, it, expect } from 'vitest';
import * as path from 'path';
import {
    cocDevTunnelCliResolve,
    cocDevTunnelEnv,
    cocDevTunnelStore,
    COC_DEVTUNNEL_FILENAME,
} from '../src/devtunnel-coc-defaults';
import { resolveDevTunnelCliPath, readDevTunnelConfig, resolveUrlTimeoutMs, resolveLivenessIntervalMs, resolveRestartIntervalMs } from '@plusplusoneplusplus/devtunnel';

describe('CoC Dev Tunnel defaults', () => {
    it('keeps the desktop-devtunnel.json file and the -coc tunnel suffix', () => {
        const files = new Map<string, string>();
        const config = readDevTunnelConfig('/data', cocDevTunnelStore({
            readText: (p) => {
                files.set('read', p);
                throw Object.assign(new Error('missing'), { code: 'ENOENT' });
            },
        }));
        expect(files.get('read')).toBe(path.join('/data', COC_DEVTUNNEL_FILENAME));
        expect(config.tunnelId).toMatch(/-coc$/);
    });

    it('lets CoCContainer override the suffix while keeping the file name', () => {
        expect(cocDevTunnelStore({ defaultSuffix: 'coccontainer' })).toMatchObject({
            fileName: COC_DEVTUNNEL_FILENAME,
            defaultSuffix: 'coccontainer',
        });
    });

    it('finds the CLI in ~/.coc/bin after PATH', () => {
        const fallback = path.join('/home/me', '.coc', 'bin', 'devtunnel');
        expect(resolveDevTunnelCliPath({
            ...cocDevTunnelCliResolve('/home/me'),
            platform: 'linux',
            env: { PATH: '/usr/bin' },
            fileExists: (p) => p === fallback,
        })).toBe(fallback);
    });

    it('maps COC_DEVTUNNEL_* overrides onto the library env names', () => {
        const env = cocDevTunnelEnv({
            COC_DEVTUNNEL_URL_TIMEOUT: '45',
            COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC: '90',
            COC_DEVTUNNEL_RESTART_INTERVAL_HOURS: '2',
        });
        expect(resolveUrlTimeoutMs(env)).toBe(45_000);
        expect(resolveLivenessIntervalMs(env)).toBe(90_000);
        expect(resolveRestartIntervalMs(env)).toBe(2 * 60 * 60 * 1000);
    });

    it('leaves the library env names alone when no CoC override is set', () => {
        expect(cocDevTunnelEnv({ DEVTUNNEL_MANAGER_URL_TIMEOUT_SEC: '12' }).DEVTUNNEL_MANAGER_URL_TIMEOUT_SEC).toBe('12');
    });
});
