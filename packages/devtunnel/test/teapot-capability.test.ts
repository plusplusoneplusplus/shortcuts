import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PairingOptions } from '@plusplusoneplusplus/coc-native';
import { TEAPOT_PAIRING_ADAPTER } from '../src/capabilities/teapot';
import { parseDevTunnelProfile, type DevTunnelPairingContext } from '../src/profile';
import teapot from '../src/profiles/teapot.json';

const mocks = vi.hoisted(() => ({
    read: vi.fn(), resolve: vi.fn(), createRunner: vi.fn(), runner: vi.fn(), currentUrl: vi.fn(),
    parse: vi.fn(), derive: vi.fn(), pairings: vi.fn(), instance: {}, nativeMint: vi.fn(), nativePhone: vi.fn(),
}));
vi.mock('../src/config', () => ({ readDevTunnelConfig: mocks.read }));
vi.mock('../src/cli', () => ({ resolveDevTunnelCliPath: mocks.resolve, createDevTunnelCliRunner: mocks.createRunner }));
vi.mock('../src/host', () => ({
    readDevTunnelPublicUrl: mocks.currentUrl, parseDevTunnelPublicUrl: mocks.parse, deriveDevTunnelPublicUrl: mocks.derive,
}));
vi.mock('@plusplusoneplusplus/coc-native', () => ({
    Pairings: class { constructor(options: unknown) { mocks.pairings(options); return mocks.instance; } },
    PairingError: class extends Error { name = 'PairingError'; constructor(readonly kind: string, message: string) { super(message); } },
    mintTunnelAccess: mocks.nativeMint, mintPhoneTunnelAccess: mocks.nativePhone,
}));

const URL_ROOT = 'https://sample-4180.usw2.devtunnels.ms';
const NOW = new Date('2030-01-01T00:00:00Z');
const EXP = NOW.getTime() / 1000 + 300;
const profile = parseDevTunnelProfile(teapot);
const saved = { tunnelId: 'selected-teapot', publicUrl: URL_ROOT, enabled: true, version: 1 };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (claims: unknown = { exp: EXP }) => `${encode({ alg: 'test' })}.${encode(claims)}.synthetic-signature`;
const result = (body: unknown) => ({ exitCode: 0, stdout: JSON.stringify(body), stderr: '' });
function context(overrides: Partial<DevTunnelPairingContext> = {}): DevTunnelPairingContext {
    return { dataDir: 'selected-data', getPort: () => 4180, env: {}, profile, ...overrides };
}
function parsed(raw: string) {
    try {
        const url = new URL(raw);
        const match = /^([a-z0-9-]+)-(\d+)\.([a-z0-9-]+)\.devtunnels\.ms$/.exec(url.hostname);
        if (url.protocol === 'https:' && match) { return { code: match[1], port: Number(match[2]), cluster: match[3] }; }
        const legacy = /^([a-z0-9-]+)\.([a-z0-9-]+)\.devtunnels\.ms$/.exec(url.hostname);
        if (url.protocol === 'https:' && legacy && url.port) { return { code: legacy[1], port: Number(url.port), cluster: legacy[2] }; }
    } catch { /* Invalid fixture URL. */ }
    return undefined;
}

beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    mocks.read.mockReturnValue({ ...saved });
    mocks.resolve.mockReturnValue('profile-cli');
    mocks.createRunner.mockReturnValue(mocks.runner);
    mocks.runner.mockResolvedValue(result({ accessTokens: { connect: jwt() } }));
    mocks.currentUrl.mockResolvedValue(URL_ROOT);
    mocks.parse.mockImplementation(parsed);
    mocks.derive.mockImplementation(({ knownUrl, port }) => {
        const parts = parsed(knownUrl);
        return parts ? `https://${parts.code}-${port ?? parts.port}.${parts.cluster}.devtunnels.ms` : undefined;
    });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('Teapot pairing capability', () => {
    it('ships a validated v1 profile with isolated discovery and existing CLI installation fallback', () => {
        expect(profile).toEqual({
            version: 1, id: 'teapot', preferenceFileName: 'teapot-devtunnel.json', defaultTunnelSuffix: 'teapot',
            cliFallbackDirectory: ['.coc', 'bin'], pairing: { capability: 'teapot' },
            environment: {
                tunnelId: 'SHORTCUTS_TEAPOT_TUNNEL_ID', tunnelUrl: 'SHORTCUTS_TEAPOT_TUNNEL_URL',
                cliTimeout: 'SHORTCUTS_TEAPOT_CLI_TIMEOUT_SEC', urlTimeout: 'SHORTCUTS_TEAPOT_URL_TIMEOUT',
                restartInterval: 'SHORTCUTS_TEAPOT_RESTART_INTERVAL_HOURS', livenessInterval: 'SHORTCUTS_TEAPOT_LIVENESS_INTERVAL_SEC',
            },
        });
    });

    it('creates the same native pairing store without invoking native tunnel discovery', () => {
        const options = { dataDir: 'data', authorizedKeysPath: 'keys', hostKeyDir: 'host-keys' } as PairingOptions;
        expect(TEAPOT_PAIRING_ADAPTER.create(options)).toBe(mocks.instance);
        expect(mocks.pairings).toHaveBeenCalledWith(options);
        expect(mocks.read).not.toHaveBeenCalled();
        expect(mocks.nativeMint).not.toHaveBeenCalled(); expect(mocks.nativePhone).not.toHaveBeenCalled();
    });

    it('uses the selected preference pair ahead of profile env and ambient CoC discovery', async () => {
        vi.stubEnv('COC_DEVTUNNEL_ID', 'ambient-coc'); vi.stubEnv('COC_DEVTUNNEL_URL', 'https://ambient-4180.usw2.devtunnels.ms');
        const env = {
            SHORTCUTS_TEAPOT_TUNNEL_ID: 'env-teapot', SHORTCUTS_TEAPOT_TUNNEL_URL: 'https://env-4180.usw2.devtunnels.ms',
            COC_DEVTUNNEL_ID: 'other-coc', COC_DEVTUNNEL_URL: 'https://other-4180.usw2.devtunnels.ms',
        };
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context({ env }))).resolves.toEqual({ url: URL_ROOT, token: jwt(), expiresAt: new Date(EXP * 1000) });
        expect(mocks.read).toHaveBeenCalledWith('selected-data', { fileName: 'teapot-devtunnel.json' });
        expect(mocks.runner).toHaveBeenCalledExactlyOnceWith('profile-cli', ['token', 'selected-teapot', '--scopes', 'connect', '--json']);
        expect(mocks.currentUrl).toHaveBeenCalledWith({ tunnelId: 'selected-teapot', port: 4180, cliPath: 'profile-cli', runner: mocks.runner });
        expect(mocks.nativeMint).not.toHaveBeenCalled(); expect(mocks.nativePhone).not.toHaveBeenCalled();
    });

    it('honors renamed profile discovery fields and only falls back to a complete profile-env pair', async () => {
        mocks.read.mockReturnValue({ tunnelId: 'stored-id-without-url', enabled: false, version: 1 });
        const renamed = parseDevTunnelProfile({ ...teapot, preferenceFileName: 'other.json', environment: { ...teapot.environment, tunnelId: 'SELECTED_ID', tunnelUrl: 'SELECTED_URL' } });
        await TEAPOT_PAIRING_ADAPTER.mintAccess(context({ profile: renamed, env: { SELECTED_ID: 'env-teapot', SELECTED_URL: URL_ROOT } }));
        expect(mocks.read).toHaveBeenCalledWith('selected-data', { fileName: 'other.json' });
        expect(mocks.runner).toHaveBeenCalledWith('profile-cli', ['token', 'env-teapot', '--scopes', 'connect', '--json']);
        mocks.runner.mockClear();
        for (const env of [{ SHORTCUTS_TEAPOT_TUNNEL_ID: 'env-teapot' }, { SHORTCUTS_TEAPOT_TUNNEL_URL: URL_ROOT }, { COC_DEVTUNNEL_ID: 'coc', COC_DEVTUNNEL_URL: URL_ROOT }, {}]) {
            await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context({ env }))).rejects.toMatchObject({ kind: 'FailedPrecondition' });
        }
        expect(mocks.runner).not.toHaveBeenCalled();
    });

    it('uses the caller resolver and runner without rediscovering or replacing them', async () => {
        const resolveCliPath = vi.fn(() => 'caller-cli');
        const runner = vi.fn().mockResolvedValue(result({ token: jwt() }));
        await TEAPOT_PAIRING_ADAPTER.mintAccess(context({ resolveCliPath, runner }));
        expect(resolveCliPath).toHaveBeenCalledOnce();
        expect(runner).toHaveBeenCalledExactlyOnceWith('caller-cli', ['token', 'selected-teapot', '--scopes', 'connect', '--json']);
        expect(mocks.resolve).not.toHaveBeenCalled(); expect(mocks.createRunner).not.toHaveBeenCalled();
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context({ resolveCliPath: () => undefined, runner }))).rejects.toMatchObject({ kind: 'Unavailable' });
        expect(mocks.resolve).not.toHaveBeenCalled(); expect(runner).toHaveBeenCalledOnce();
    });

    it('maps only the selected timeout name without changing either environment', async () => {
        const env = { PATH: 'selected-path', SHORTCUTS_TEAPOT_CLI_TIMEOUT_SEC: '7', COC_DEVTUNNEL_CLI_TIMEOUT_SEC: '99' };
        const original = { ...process.env };
        await TEAPOT_PAIRING_ADAPTER.mintAccess(context({ env }));
        expect(mocks.resolve).toHaveBeenCalledWith({ env, fallbackDirectory: ['.coc', 'bin'] });
        expect(mocks.createRunner).toHaveBeenCalledWith({ ...env, COC_DEVTUNNEL_CLI_TIMEOUT_SEC: '7' });
        await TEAPOT_PAIRING_ADAPTER.mintAccess(context({ env: { COC_DEVTUNNEL_CLI_TIMEOUT_SEC: '99' } }));
        expect(mocks.createRunner).toHaveBeenLastCalledWith({ COC_DEVTUNNEL_CLI_TIMEOUT_SEC: undefined });
        expect(env.COC_DEVTUNNEL_CLI_TIMEOUT_SEC).toBe('99'); expect(process.env).toEqual(original);
    });

    it.each(['accessTokens', 'token', 'accessToken'])('accepts supported object token fields: %s', async field => {
        mocks.runner.mockResolvedValue(result(field === 'accessTokens' ? { accessTokens: { connect: jwt() } } : { [field]: jwt() }));
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).resolves.toMatchObject({ token: jwt(), expiresAt: new Date(EXP * 1000) });
    });

    it('accepts the observed CLI JSON envelope with JWT expiry as the token lifetime', async () => {
        mocks.runner.mockResolvedValue(result({
            tunneldId: 'selected-teapot', ports: [], scope: 'connect', lifeTime: '01:00:00',
            expiration: new Date(EXP * 1000).toISOString(), token: jwt(),
        }));
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).resolves.toMatchObject({ token: jwt(), expiresAt: new Date(EXP * 1000) });
    });

    it('sanitizes discovery, resolution and runner-factory exceptions, and missing CLI', async () => {
        const failure = new Error('private-cli-diagnostic');
        mocks.currentUrl.mockRejectedValueOnce(failure);
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).rejects.toMatchObject({ kind: 'Unavailable', message: 'Unable to issue tunnel access' });
        mocks.resolve.mockImplementationOnce(() => { throw failure; });
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).rejects.toMatchObject({ kind: 'Unavailable', message: 'Unable to issue tunnel access' });
        mocks.createRunner.mockImplementationOnce(() => { throw failure; });
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).rejects.toMatchObject({ kind: 'Unavailable', message: 'Unable to issue tunnel access' });
        mocks.resolve.mockReturnValueOnce(undefined);
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).rejects.toMatchObject({ kind: 'Unavailable', message: 'Unable to issue tunnel access' });
        expect(mocks.runner).not.toHaveBeenCalled();
    });

    it.each([
        undefined, null, {}, [], 'plain-token', { tokens: { connect: jwt() } }, { accessTokens: { host: jwt() } },
        { accessTokens: { connect: 42 } }, { token: '' }, { token: 'not-a-jwt' }, { token: jwt(), accessToken: jwt() },
    ])('rejects unknown or ambiguous JSON body %#', async body => {
        mocks.runner.mockResolvedValue(result(body));
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).rejects.toMatchObject({ kind: 'Unavailable', message: 'Unable to issue tunnel access' });
    });

    it.each([{}, null, { exp: EXP.toString() }, { exp: 0 }, { exp: -1 }, { exp: NOW.getTime() / 1000 }, { exp: EXP - 600 }, { exp: 1e100 }])('requires an actual future JWT expiry %#', async claims => {
        mocks.runner.mockResolvedValue(result({ token: jwt(claims) }));
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).rejects.toMatchObject({ kind: 'Unavailable', message: 'Unable to issue tunnel access' });
    });

    it('never leaks CLI stdout, stderr, exceptions or token values through errors or logging', async () => {
        const secret = `sensitive output ${jwt()}`;
        const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(process.stderr, 'write').mockReturnValue(true)];
        const failures = [
            { exitCode: 1, stdout: secret, stderr: secret },
            { exitCode: 0, stdout: secret, stderr: secret },
            { ...result({ token: jwt() }), spawnError: new Error(secret) },
            { exitCode: 0, stdout: `{\"token\":\"${secret}\"}`, stderr: secret },
        ];
        for (const failure of failures) {
            mocks.runner.mockResolvedValue(failure);
            await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).rejects.toMatchObject({ kind: 'Unavailable', message: 'Unable to issue tunnel access' });
        }
        mocks.runner.mockRejectedValue(new Error(secret));
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).rejects.toMatchObject({ kind: 'Unavailable', message: 'Unable to issue tunnel access' });
        for (const log of logs) { expect(log).not.toHaveBeenCalled(); }
    });

    it.each([
        'http://sample-4180.usw2.devtunnels.ms', 'https://example.com', 'https://sample-4180.usw2.devtunnels.ms.example.com',
        'https://sample-4181.usw2.devtunnels.ms', `${URL_ROOT}/api`, `${URL_ROOT}?token=secret`, `${URL_ROOT}#fragment`,
        `${URL_ROOT}?`, `${URL_ROOT}#`, 'https://user:secret@sample-4180.usw2.devtunnels.ms', `${URL_ROOT}:444`,
        `${URL_ROOT}/../`, `${URL_ROOT}/\\`, ` ${URL_ROOT}`, `${URL_ROOT}\n`, 'not a URL',
    ])('rejects non-root, unsafe or wrong-port selected URLs %#', async publicUrl => {
        mocks.read.mockReturnValue({ ...saved, publicUrl });
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).rejects.toMatchObject({ kind: 'FailedPrecondition' });
        expect(mocks.runner).not.toHaveBeenCalled();
    });

    it('canonicalizes either native public URL shape without changing the configured port', async () => {
        mocks.read.mockReturnValue({ ...saved, publicUrl: 'https://sample.usw2.devtunnels.ms:4180/' });
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).resolves.toMatchObject({ url: URL_ROOT });
        expect(mocks.parse).toHaveBeenCalledWith('https://sample.usw2.devtunnels.ms:4180/');
        expect(mocks.derive).toHaveBeenCalledWith({ knownUrl: 'https://sample.usw2.devtunnels.ms:4180/', port: 4180 });
    });

    it.each(['', '--scopes', 'bad id', 'other/id', 'id\n', 'x'.repeat(129)])('rejects malformed or option-like tunnel IDs %#', async tunnelId => {
        mocks.read.mockReturnValue({ ...saved, tunnelId });
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).rejects.toMatchObject({ kind: 'FailedPrecondition' });
        expect(mocks.runner).not.toHaveBeenCalled();
    });

    it.each([0, -1, 65536, 4180.5, NaN])('rejects invalid active port %s', async port => {
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context({ getPort: () => port }))).rejects.toMatchObject({ kind: 'FailedPrecondition' });
        expect(mocks.runner).not.toHaveBeenCalled();
    });

    it('normalizes an unavailable active server port without exposing caller diagnostics', async () => {
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context({ getPort: () => { throw new Error('private-port-diagnostic'); } }))).rejects.toMatchObject({ kind: 'FailedPrecondition', message: 'The selected tunnel is not ready for pairing' });
        expect(mocks.runner).not.toHaveBeenCalled();
    });

    it.each([undefined, 'https://different-4180.usw2.devtunnels.ms', 'https://sample-4181.usw2.devtunnels.ms'])('does not mint for a stale URL/ID mapping %#', async current => {
        mocks.currentUrl.mockResolvedValue(current);
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).rejects.toMatchObject({ kind: 'FailedPrecondition' });
        expect(mocks.runner).not.toHaveBeenCalled();
    });

    it('uses the exact live host identity and URL when the CLI omits public URLs', async () => {
        const hosted = { tunnelId: saved.tunnelId, url: `${URL_ROOT}/`, port: 4180 };
        const getHostedTunnel = vi.fn(() => hosted);
        mocks.currentUrl.mockResolvedValue(undefined);
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context({ getHostedTunnel }))).resolves.toMatchObject({ url: URL_ROOT, token: jwt() });
        expect(getHostedTunnel).toHaveBeenCalledTimes(2);
        expect(mocks.currentUrl).not.toHaveBeenCalled();
        expect(mocks.runner).toHaveBeenCalledExactlyOnceWith('profile-cli', ['token', saved.tunnelId, '--scopes', 'connect', '--json']);
    });

    it('fails closed without service fallback when the live host is unavailable, mismatched or changes during mint', async () => {
        const hosted = { tunnelId: saved.tunnelId, url: URL_ROOT, port: 4180 };
        const invalid = [undefined, { ...hosted, tunnelId: 'stale-id' }, { ...hosted, url: 'https://different-4180.usw2.devtunnels.ms' }, { ...hosted, port: 4181 }];
        for (const value of invalid) {
            await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context({ getHostedTunnel: () => value }))).rejects.toMatchObject({ kind: 'FailedPrecondition' });
        }
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context({ getHostedTunnel: () => { throw new Error('private-host-diagnostic'); } }))).rejects.toMatchObject({ kind: 'FailedPrecondition', message: 'The selected tunnel is not ready for pairing' });
        expect(mocks.runner).not.toHaveBeenCalled();
        for (const value of invalid) {
            const getHostedTunnel = vi.fn().mockReturnValueOnce(hosted).mockReturnValueOnce(value);
            await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context({ getHostedTunnel }))).rejects.toMatchObject({ kind: 'FailedPrecondition' });
        }
        expect(mocks.runner).toHaveBeenCalledTimes(invalid.length);
        expect(mocks.currentUrl).not.toHaveBeenCalled();
    });

    it('does not publish access when selected identity, URL or active port changes during minting', async () => {
        for (const changed of [{ ...saved, tunnelId: 'replacement' }, { ...saved, publicUrl: 'https://different-4180.usw2.devtunnels.ms' }]) {
            mocks.read.mockReset().mockReturnValueOnce(saved).mockReturnValueOnce(changed);
            await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context())).rejects.toMatchObject({ kind: 'FailedPrecondition' });
        }
        mocks.read.mockReturnValue(saved);
        const getPort = vi.fn().mockReturnValueOnce(4180).mockReturnValue(4181);
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context({ getPort }))).rejects.toMatchObject({ kind: 'FailedPrecondition' });
    });

    it('fails closed on unreadable selected configuration without environment or CoC fallback', async () => {
        mocks.read.mockImplementation(() => { throw new Error('private-file-content'); });
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context({ env: { SHORTCUTS_TEAPOT_TUNNEL_ID: 'env', SHORTCUTS_TEAPOT_TUNNEL_URL: URL_ROOT } }))).rejects.toMatchObject({ kind: 'FailedPrecondition', message: 'The selected tunnel is not ready for pairing' });
        expect(mocks.runner).not.toHaveBeenCalled();
    });

    it('rejects phone-only forwarding without invoking its ensure hook or any discovery', async () => {
        const phonePort = { ensure: vi.fn() };
        await expect(TEAPOT_PAIRING_ADAPTER.mintAccess(context({ phonePort }))).rejects.toMatchObject({ kind: 'FailedPrecondition' });
        expect(phonePort.ensure).not.toHaveBeenCalled(); expect(mocks.read).not.toHaveBeenCalled();
        expect(mocks.runner).not.toHaveBeenCalled(); expect(mocks.nativePhone).not.toHaveBeenCalled();
    });
});
