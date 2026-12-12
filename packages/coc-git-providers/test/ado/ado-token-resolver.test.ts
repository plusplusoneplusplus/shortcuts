import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { AuthError, MicrosoftTokenProvider, NativeAddonLoadError, type MicrosoftToken } from '@plusplusoneplusplus/coc-native';
import {
    ADO_RESOURCE_ID,
    disposeAdoTokenResolver,
    invalidateAdoAccessToken,
    resetAdoTokenResolverForTests,
    resolveAdoAccessToken,
    resolveAdoAccessTokenValue,
    warmAdoAccessToken,
} from '../../src/ado/ado-token-resolver';

vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    MicrosoftTokenProvider: vi.fn(),
}));

const token: MicrosoftToken = {
    accessToken: 'test-access-token',
    expiresAt: 1_700_003_600_000,
    tokenType: 'Bearer',
    source: 'azure-cli',
    target: ADO_RESOURCE_ID,
    account: { id: 'account@example.test', tenant: '00000000-0000-0000-0000-000000000001' },
};

function mockProvider() {
    return {
        getToken: vi.fn<() => Promise<MicrosoftToken>>().mockResolvedValue(token),
        dispose: vi.fn(),
    };
}

let provider: ReturnType<typeof mockProvider>;
// Token expiry is 1_700_003_600_000; the clock starts an hour before it.
let clock = 1_700_000_000_000;

beforeEach(() => {
    clock = 1_700_000_000_000;
    resetAdoTokenResolverForTests(() => clock);
    vi.clearAllMocks();
    provider = mockProvider();
    vi.mocked(MicrosoftTokenProvider).mockImplementation(function () {
        return provider as MicrosoftTokenProvider;
    });
});

afterEach(() => {
    resetAdoTokenResolverForTests();
    vi.unstubAllEnvs();
});

describe('native ADO token resolver', () => {
    it('uses explicit Azure CLI source, ADO target and automatic refresh', async () => {
        await expect(resolveAdoAccessToken()).resolves.toEqual({
            token: token.accessToken,
            expiresAt: token.expiresAt,
            account: { upn: token.account.id, displayName: token.account.id, adoId: null },
        });
        expect(MicrosoftTokenProvider).toHaveBeenCalledExactlyOnceWith({
            source: 'azure-cli',
            refresh: 'auto',
            expiryMarginSeconds: 300,
            azureCli: {
                selection: 'active-account',
                namespace: expect.stringMatching(/^coc-ado-/),
                resource: ADO_RESOURCE_ID,
            },
        });
    });

    it('asks for an explicit connected account and keeps it apart from the active account', async () => {
        const account = { upn: 'alice@contoso.test', tenant: 'tenant-a', subscription: 'sub-a' };
        await resolveAdoAccessTokenValue({ account });
        await resolveAdoAccessTokenValue({ account: { ...account, upn: 'ALICE@contoso.test' } });
        await resolveAdoAccessTokenValue();
        expect(MicrosoftTokenProvider).toHaveBeenCalledTimes(2);
        expect(vi.mocked(MicrosoftTokenProvider).mock.calls[0][0]).toEqual({
            source: 'azure-cli',
            refresh: 'auto',
            expiryMarginSeconds: 300,
            azureCli: {
                namespace: expect.stringMatching(/^coc-ado-/),
                account: { id: 'alice@contoso.test', tenant: 'tenant-a' },
                subscription: 'sub-a',
                resource: ADO_RESOURCE_ID,
            },
        });
        disposeAdoTokenResolver();
        expect(provider.dispose).toHaveBeenCalledTimes(2);
    });

    it('shares a provider across concurrent workspace callers', async () => {
        const results = await Promise.all([
            resolveAdoAccessTokenValue(),
            resolveAdoAccessTokenValue(),
            resolveAdoAccessTokenValue(),
        ]);
        expect(results).toEqual(Array(3).fill(token.accessToken));
        expect(MicrosoftTokenProvider).toHaveBeenCalledOnce();
        // Concurrent callers share one native call (one Azure CLI round).
        expect(provider.getToken).toHaveBeenCalledOnce();
    });

    it('reuses a confirmed token without asking native auth (no Azure CLI run per request)', async () => {
        await resolveAdoAccessTokenValue();
        clock += 30_000;
        expect(await resolveAdoAccessTokenValue()).toBe(token.accessToken);
        expect(await resolveAdoAccessTokenValue()).toBe(token.accessToken);
        expect(provider.getToken).toHaveBeenCalledOnce();
    });

    it('re-confirms the account in the background at most once a minute, serving the token meanwhile', async () => {
        await resolveAdoAccessTokenValue();
        clock += 61_000;
        let finish!: (value: MicrosoftToken) => void;
        provider.getToken.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
        // Served from cache while the re-check runs; a second caller does not start another.
        expect(await resolveAdoAccessTokenValue()).toBe(token.accessToken);
        expect(await resolveAdoAccessTokenValue()).toBe(token.accessToken);
        expect(provider.getToken).toHaveBeenCalledTimes(2);
        finish({ ...token, accessToken: 'reconfirmed-token' });
        await vi.waitFor(async () => expect(await resolveAdoAccessTokenValue()).toBe('reconfirmed-token'));
        expect(provider.getToken).toHaveBeenCalledTimes(2);
    });

    it('goes to native auth for renewal once the token is inside the expiry margin', async () => {
        provider.getToken.mockResolvedValueOnce(token)
            .mockResolvedValueOnce({ ...token, accessToken: 'renewed-token', expiresAt: token.expiresAt + 3600_000 });
        expect(await resolveAdoAccessTokenValue()).toBe(token.accessToken);
        clock = token.expiresAt - 299_000;
        expect(await resolveAdoAccessToken()).toMatchObject({
            token: 'renewed-token', expiresAt: token.expiresAt + 3600_000,
        });
        expect(provider.getToken).toHaveBeenCalledTimes(2);
        expect(MicrosoftTokenProvider).toHaveBeenCalledOnce();
    });

    it('a failed background re-check reaches the next caller instead of the old token', async () => {
        await resolveAdoAccessTokenValue();
        clock += 61_000;
        provider.getToken.mockRejectedValueOnce(new AuthError('LoginRequired'));
        expect(await resolveAdoAccessTokenValue()).toBe(token.accessToken);
        provider.getToken.mockRejectedValueOnce(new AuthError('LoginRequired'));
        await vi.waitFor(() => expect(provider.getToken).toHaveBeenCalledTimes(2));
        await expect(resolveAdoAccessTokenValue()).rejects.toMatchObject({ code: 'LoginRequired' });
    });

    it('invalidate drops the reused token so the next call asks native auth', async () => {
        await resolveAdoAccessTokenValue();
        invalidateAdoAccessToken();
        await resolveAdoAccessTokenValue();
        expect(provider.getToken).toHaveBeenCalledTimes(2);
    });

    it('warm starts one acquisition that the first caller then shares', async () => {
        let finish!: (value: MicrosoftToken) => void;
        provider.getToken.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
        warmAdoAccessToken();
        warmAdoAccessToken();
        const first = resolveAdoAccessTokenValue();
        expect(provider.getToken).toHaveBeenCalledOnce();
        finish(token);
        expect(await first).toBe(token.accessToken);
        warmAdoAccessToken();
        expect(provider.getToken).toHaveBeenCalledOnce();
    });

    it('a failed warm-up is reported by the next caller, not swallowed into a token', async () => {
        provider.getToken.mockRejectedValueOnce(new AuthError('LoginRequired'));
        warmAdoAccessToken();
        await vi.waitFor(() => expect(provider.getToken).toHaveBeenCalledOnce());
        provider.getToken.mockRejectedValueOnce(new AuthError('LoginRequired'));
        await expect(resolveAdoAccessTokenValue()).rejects.toMatchObject({ code: 'LoginRequired' });
    });

    it('normalizes host directories and honors COC_DATA_DIR', async () => {
        const dataDir = path.resolve('host-data');
        vi.stubEnv('COC_DATA_DIR', dataDir);
        await resolveAdoAccessTokenValue();
        await resolveAdoAccessTokenValue({ dataDir: path.join(dataDir, 'nested', '..') });
        expect(MicrosoftTokenProvider).toHaveBeenCalledOnce();
    });

    it('isolates authentication lifetimes and namespaces for different hosts', async () => {
        await resolveAdoAccessTokenValue({ dataDir: path.resolve('host-one') });
        await resolveAdoAccessTokenValue({ dataDir: path.resolve('host-two') });
        const calls = vi.mocked(MicrosoftTokenProvider).mock.calls;
        expect(calls).toHaveLength(2);
        expect(calls[0][0]).not.toEqual(calls[1][0]);
    });

    it.each(['LoginRequired', 'AccountMismatch', 'TokenExpired', 'TimedOut', 'Cancelled'] as const)(
        'preserves %s without null results, retries or fallback',
        async code => {
            const error = new AuthError(code);
            provider.getToken.mockRejectedValueOnce(error);
            await expect(resolveAdoAccessTokenValue()).rejects.toBe(error);
            expect(provider.getToken).toHaveBeenCalledOnce();
            expect(MicrosoftTokenProvider).toHaveBeenCalledOnce();
        },
    );

    it('preserves native installation errors and does not retain a failed constructor', async () => {
        const error = new NativeAddonLoadError('native authentication unavailable');
        vi.mocked(MicrosoftTokenProvider).mockImplementationOnce(function () { throw error; });
        await expect(resolveAdoAccessToken()).rejects.toBe(error);
        await expect(resolveAdoAccessTokenValue()).resolves.toBe(token.accessToken);
        expect(MicrosoftTokenProvider).toHaveBeenCalledTimes(2);
    });

    it('disposes only the selected host and selects afresh on the next call', async () => {
        const first = provider;
        const second = mockProvider();
        vi.mocked(MicrosoftTokenProvider)
            .mockImplementationOnce(function () { return first as MicrosoftTokenProvider; })
            .mockImplementationOnce(function () { return second as MicrosoftTokenProvider; });
        const one = path.resolve('host-one');
        const two = path.resolve('host-two');
        await resolveAdoAccessTokenValue({ dataDir: one });
        await resolveAdoAccessTokenValue({ dataDir: two });
        disposeAdoTokenResolver(one);
        disposeAdoTokenResolver(one);
        expect(first.dispose).toHaveBeenCalledOnce();
        expect(second.dispose).not.toHaveBeenCalled();
        await resolveAdoAccessTokenValue({ dataDir: two });
        expect(MicrosoftTokenProvider).toHaveBeenCalledTimes(2);
        await resolveAdoAccessTokenValue({ dataDir: one });
        expect(MicrosoftTokenProvider).toHaveBeenCalledTimes(3);
    });

    it('rejects late acquisitions after shutdown rather than returning a revoked token', async () => {
        let complete!: (value: MicrosoftToken) => void;
        provider.getToken.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
        const pending = resolveAdoAccessTokenValue();
        disposeAdoTokenResolver();
        complete(token);
        await expect(pending).rejects.toMatchObject({ code: 'Disposed' });
        expect(provider.dispose).toHaveBeenCalledOnce();
    });

    it('does not discard a provider on account mismatch and silently switch identities', async () => {
        await resolveAdoAccessTokenValue();
        clock += 61_000;
        provider.getToken.mockRejectedValue(new AuthError('AccountMismatch'));
        // The background re-check finds the mismatch; later callers get it.
        await resolveAdoAccessTokenValue();
        await vi.waitFor(() => expect(provider.getToken).toHaveBeenCalledTimes(2));
        await expect(resolveAdoAccessTokenValue()).rejects.toMatchObject({ code: 'AccountMismatch' });
        await expect(resolveAdoAccessTokenValue()).rejects.toMatchObject({ code: 'AccountMismatch' });
        expect(MicrosoftTokenProvider).toHaveBeenCalledOnce();
    });
});
