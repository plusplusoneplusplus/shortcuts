import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { findHostedTunnel, hostedTunnelIdFromArgs, tunnelUrlForPort, type CliRunner } from '../../src/server/rpc/hosted-tunnel';
import { cliTunnelAccess } from '../../src/server/rpc/device-service';

const PORT_LIST = 'Port Number  Protocol  URI\n4000  http  https://k0n84s8w-4000.usw2.devtunnels.ms/\n4000  http  https://k0n84s8w-4000-inspect.usw2.devtunnels.ms/\n';
// header.payload.signature with exp = 2026-12-14T00:00:00Z
const JWT = `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify({ exp: Date.UTC(2026, 11, 14) / 1000 })).toString('base64url')}.c2lnbmF0dXJlc2lnbmF0dXJl`;

describe('hosted Dev Tunnel discovery', () => {
    let dataDir: string;
    let calls: string[][];
    const run: CliRunner = async (_cli, args) => {
        calls.push(args);
        if (args[0] === 'port' && args[1] === 'list') {return args[2] === 'box-coc' ? { ok: true, output: PORT_LIST } : { ok: true, output: 'no ports' };}
        if (args[0] === 'token') {return { ok: true, output: `Token tunnel ID: ${args[1]}\nToken: ${JWT}\n` };}
        return { ok: false, output: 'unexpected' };
    };
    const base = () => ({ dataDir, port: 4000, cli: '/bin/devtunnel', run, env: {}, listProcesses: async () => [] as string[][] });

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-hosted-tunnel-'));
        calls = [];
    });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    it('prefers the desktop app tunnel', async () => {
        fs.writeFileSync(path.join(dataDir, 'desktop-devtunnel.json'), JSON.stringify({ tunnelId: 'mac-coc', enabled: true, version: 1, publicUrl: 'https://abc-4000.usw2.devtunnels.ms' }));
        await expect(findHostedTunnel({ ...base(), env: { COC_DEVTUNNEL_ID: 'other' } }))
            .resolves.toEqual({ tunnelId: 'mac-coc', url: 'https://abc-4000.usw2.devtunnels.ms', source: 'desktop' });
        expect(calls).toEqual([]);
    });

    it('uses COC_DEVTUNNEL_ID and URL from the serve loop without calling the CLI', async () => {
        await expect(findHostedTunnel({ ...base(), env: { COC_DEVTUNNEL_ID: 'box-coc', COC_DEVTUNNEL_URL: 'https://k0n84s8w-4000.usw2.devtunnels.ms' } }))
            .resolves.toEqual({ tunnelId: 'box-coc', url: 'https://k0n84s8w-4000.usw2.devtunnels.ms', source: 'env' });
        expect(calls).toEqual([]);
    });

    it('looks up the URL for this port when only COC_DEVTUNNEL_ID is set', async () => {
        await expect(findHostedTunnel({ ...base(), env: { COC_DEVTUNNEL_ID: 'box-coc' } }))
            .resolves.toEqual({ tunnelId: 'box-coc', url: 'https://k0n84s8w-4000.usw2.devtunnels.ms', source: 'env' });
        expect(calls).toEqual([['port', 'list', 'box-coc']]);
    });

    it('finds a `devtunnel host <id>` process forwarding this port', async () => {
        const listProcesses = async () => [
            ['/usr/bin/node', 'coc', 'serve'],
            ['/home/me/.coc/bin/devtunnel', 'host', 'old-coc'],
            ['devtunnel', 'host', '--verbosity', 'info', 'box-coc'],
        ];
        await expect(findHostedTunnel({ ...base(), listProcesses }))
            .resolves.toEqual({ tunnelId: 'box-coc', url: 'https://k0n84s8w-4000.usw2.devtunnels.ms', source: 'process' });
        expect(calls).toEqual([['port', 'list', 'old-coc'], ['port', 'list', 'box-coc']]);
    });

    it('finds nothing when no tunnel shares the server', async () => {
        await expect(findHostedTunnel(base())).resolves.toBeUndefined();
        await expect(findHostedTunnel({ ...base(), listProcesses: async () => [['devtunnel', 'host', '-p', '4000']] })).resolves.toBeUndefined();
    });

    it('reads the tunnel id only from `devtunnel host` command lines', () => {
        expect(hostedTunnelIdFromArgs(['devtunnel', 'host', 'box-coc'])).toBe('box-coc');
        expect(hostedTunnelIdFromArgs(['C:\\Tools\\devtunnel.exe', 'host', '-d', 'my box', 'win-coc'])).toBe('win-coc');
        expect(hostedTunnelIdFromArgs(['devtunnel', 'host', '-p', '4000'])).toBeUndefined();
        expect(hostedTunnelIdFromArgs(['devtunnel', 'show', 'box-coc'])).toBeUndefined();
        expect(hostedTunnelIdFromArgs(['vim', 'devtunnel'])).toBeUndefined();
    });

    it('picks the canonical URL for the port from either URL shape', () => {
        expect(tunnelUrlForPort(PORT_LIST, 4000)).toBe('https://k0n84s8w-4000.usw2.devtunnels.ms');
        expect(tunnelUrlForPort('https://k0n84s8w.usw2.devtunnels.ms:4000/', 4000)).toBe('https://k0n84s8w-4000.usw2.devtunnels.ms');
        expect(tunnelUrlForPort(PORT_LIST, 5000)).toBeUndefined();
    });

    it('mints a connect token for a CLI-hosted tunnel on a headless server', async () => {
        const mint = cliTunnelAccess(dataDir, () => 4000, { cli: '/bin/devtunnel', run, env: { COC_DEVTUNNEL_ID: 'box-coc' }, listProcesses: async () => [] });
        await expect(mint()).resolves.toEqual({ url: 'https://k0n84s8w-4000.usw2.devtunnels.ms', token: JWT, expiresAt: new Date('2026-12-14T00:00:00Z') });
        expect(calls).toContainEqual(['token', 'box-coc', '--scopes', 'connect']);
    });

    it('explains how to share the server when no tunnel is found', async () => {
        const mint = cliTunnelAccess(dataDir, () => 4000, { cli: '/bin/devtunnel', run, env: {}, listProcesses: async () => [] });
        const err = await mint().catch(e => e as ConnectError);
        expect(err).toBeInstanceOf(ConnectError);
        expect(err.code).toBe(Code.FailedPrecondition);
        expect(err.rawMessage).toContain('devtunnel host <id>');
    });
});
