/**
 * Tests for ProviderFactory — detectProviderType, parseGitHubRemote,
 * parseAdoRemote, and createPullRequestsService.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProviderFactory, resetProviderServicesForTests, type GitProvidersCredentials as ProvidersFileConfig } from '../src/provider-factory';
import { ProviderType } from '../src/providers/types';

// Mock the ADO token, identity and adapter seams the factory calls.
vi.mock('../src/ado/ado-token-resolver', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/ado/ado-token-resolver')>()),
    resolveAdoAccessTokenValue: vi.fn(),
}));
vi.mock('../src/ado/ado-identity-resolver', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/ado/ado-identity-resolver')>()),
    getOrResolveAdoUserId: vi.fn(),
}));
vi.mock('../src/ado/create-ado-adapter', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../src/ado/create-ado-adapter')>();
    return { ...actual, createAdoPullRequestsAdapter: vi.fn(actual.createAdoPullRequestsAdapter) };
});

import { resolveAdoAccessTokenValue } from '../src/ado/ado-token-resolver';
import { getOrResolveAdoUserId } from '../src/ado/ado-identity-resolver';
import { createAdoPullRequestsAdapter } from '../src/ado/create-ado-adapter';

// ── detectProviderType ────────────────────────────────────────────────────────

describe('ProviderFactory.detectProviderType', () => {
    it('returns GitHub for https github.com URL', () => {
        expect(ProviderFactory.detectProviderType('https://github.com/org/repo.git')).toBe(ProviderType.GitHub);
    });

    it('returns GitHub for SSH github.com URL', () => {
        expect(ProviderFactory.detectProviderType('git@github.com:org/repo.git')).toBe(ProviderType.GitHub);
    });

    it('returns ADO for dev.azure.com URL', () => {
        expect(ProviderFactory.detectProviderType('https://dev.azure.com/org/proj/_git/repo')).toBe(ProviderType.ADO);
    });

    it('returns ADO for visualstudio.com URL', () => {
        expect(ProviderFactory.detectProviderType('https://org.visualstudio.com/proj/_git/repo')).toBe(ProviderType.ADO);
    });

    it('returns null for unknown host', () => {
        expect(ProviderFactory.detectProviderType('https://gitlab.com/org/repo.git')).toBeNull();
    });

    it('returns null for empty string', () => {
        expect(ProviderFactory.detectProviderType('')).toBeNull();
    });
});

// ── parseGitHubRemote ─────────────────────────────────────────────────────────

describe('ProviderFactory.parseGitHubRemote', () => {
    it('parses HTTPS URL with .git suffix', () => {
        expect(ProviderFactory.parseGitHubRemote('https://github.com/myorg/myrepo.git')).toEqual({
            owner: 'myorg',
            repo: 'myrepo',
        });
    });

    it('parses HTTPS URL without .git suffix', () => {
        expect(ProviderFactory.parseGitHubRemote('https://github.com/myorg/myrepo')).toEqual({
            owner: 'myorg',
            repo: 'myrepo',
        });
    });

    it('parses SSH URL', () => {
        expect(ProviderFactory.parseGitHubRemote('git@github.com:myorg/myrepo.git')).toEqual({
            owner: 'myorg',
            repo: 'myrepo',
        });
    });

    it('parses SSH URL without .git suffix', () => {
        expect(ProviderFactory.parseGitHubRemote('git@github.com:myorg/myrepo')).toEqual({
            owner: 'myorg',
            repo: 'myrepo',
        });
    });

    it('returns null for non-GitHub URL', () => {
        expect(ProviderFactory.parseGitHubRemote('https://gitlab.com/org/repo.git')).toBeNull();
    });
});

// ── parseAdoRemote ────────────────────────────────────────────────────────────

describe('ProviderFactory.parseAdoRemote', () => {
    it('parses dev.azure.com URL', () => {
        expect(ProviderFactory.parseAdoRemote('https://dev.azure.com/myorg/myproject/_git/myrepo')).toEqual({
            orgUrl: 'https://dev.azure.com/myorg',
            project: 'myproject',
            repo: 'myrepo',
        });
    });

    it('parses visualstudio.com URL', () => {
        expect(ProviderFactory.parseAdoRemote('https://myorg.visualstudio.com/myproject/_git/myrepo')).toEqual({
            orgUrl: 'https://myorg.visualstudio.com',
            project: 'myproject',
            repo: 'myrepo',
        });
    });

    it.each([
        ['https://msazure.visualstudio.com/DefaultCollection/One/_git/_optimized/Storage-XStore', 'https://msazure.visualstudio.com', 'One', 'Storage-XStore'],
        ['https://dev.azure.com/myorg/myproject/_git/_full/myrepo', 'https://dev.azure.com/myorg', 'myproject', 'myrepo'],
        ['https://myorg.visualstudio.com/myproject/_git/_Optimized/myrepo', 'https://myorg.visualstudio.com', 'myproject', 'myrepo'],
    ])('reads the repo, not the ref view, from %s', (url, orgUrl, project, repo) => {
        expect(ProviderFactory.parseAdoRemote(url)).toEqual({ orgUrl, project, repo });
    });

    it('parses visualstudio.com URL with DefaultCollection', () => {
        expect(
            ProviderFactory.parseAdoRemote(
                'https://myorg.visualstudio.com/DefaultCollection/myproject/_git/myrepo',
            ),
        ).toEqual({
            orgUrl: 'https://myorg.visualstudio.com',
            project: 'myproject',
            repo: 'myrepo',
        });
    });

    it('parses visualstudio.com URL with custom collection name', () => {
        expect(
            ProviderFactory.parseAdoRemote(
                'https://myorg.visualstudio.com/MyCollection/myproject/_git/myrepo',
            ),
        ).toEqual({
            orgUrl: 'https://myorg.visualstudio.com',
            project: 'myproject',
            repo: 'myrepo',
        });
    });

    it('returns null for non-ADO URL', () => {
        expect(ProviderFactory.parseAdoRemote('https://github.com/org/repo.git')).toBeNull();
    });
});

// ── createPullRequestsService ─────────────────────────────────────────────────

describe('ProviderFactory.createPullRequestsService', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        resetProviderServicesForTests();
        (resolveAdoAccessTokenValue as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('Authentication failed: LoginRequired.'));
        // Default: no cached user identity
        (getOrResolveAdoUserId as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    });

    it('returns null when GitHub token is missing', async () => {
        const config: ProvidersFileConfig = { providers: {} };
        const result = await ProviderFactory.createPullRequestsService(
            'https://github.com/org/repo.git',
            config,
        );
        expect(result).toBeNull();
    });

    it('surfaces native login failure instead of returning a no-credentials sentinel', async () => {
        const config: ProvidersFileConfig = { providers: {} };
        await expect(ProviderFactory.createPullRequestsService(
            'https://dev.azure.com/org/proj/_git/repo',
            config,
        )).rejects.toThrow('LoginRequired');
        expect(createAdoPullRequestsAdapter).not.toHaveBeenCalled();
    });

    it('returns a service when shared resolver returns a token', async () => {
        (resolveAdoAccessTokenValue as ReturnType<typeof vi.fn>).mockResolvedValue('bearer-token-xyz');
        const config: ProvidersFileConfig = { providers: {} };
        const result = await ProviderFactory.createPullRequestsService(
            'https://dev.azure.com/org/proj/_git/repo',
            config,
        );
        expect(result).not.toBeNull();
        expect(result).not.toEqual({ error: 'no-ado-credentials' });
    });

    it('returns null for unknown provider URL', async () => {
        const config: ProvidersFileConfig = {
            providers: { github: { token: 'ghp_test' } },
        };
        const result = await ProviderFactory.createPullRequestsService(
            'https://gitlab.com/org/repo.git',
            config,
        );
        expect(result).toBeNull();
    });

    it('returns a service instance when GitHub token is present', async () => {
        const config: ProvidersFileConfig = {
            providers: { github: { token: 'ghp_testtoken123' } },
        };
        const result = await ProviderFactory.createPullRequestsService(
            'https://github.com/myorg/myrepo.git',
            config,
        );
        expect(result).not.toBeNull();
    });

    it('returns a service instance when ADO orgUrl is configured and shared resolver returns a token', async () => {
        (resolveAdoAccessTokenValue as ReturnType<typeof vi.fn>).mockResolvedValue('bearer-token-xyz');
        const config: ProvidersFileConfig = {
            providers: {
                ado: { orgUrl: 'https://dev.azure.com/myorg' },
            },
        };
        const result = await ProviderFactory.createPullRequestsService(
            'https://dev.azure.com/myorg/myproject/_git/myrepo',
            config,
        );
        expect(result).not.toBeNull();
        expect(result).not.toEqual({ error: 'no-ado-credentials' });
    });

    it('returns null when GitHub remote URL cannot be parsed', async () => {
        const config: ProvidersFileConfig = {
            providers: { github: { token: 'ghp_testtoken' } },
        };
        // malformed GitHub URL
        const result = await ProviderFactory.createPullRequestsService(
            'https://github.com/',
            config,
        );
        expect(result).toBeNull();
    });

    it('returns no-ado-credentials sentinel when ADO remote cannot be parsed', async () => {
        const config: ProvidersFileConfig = { providers: {} };
        // No orgUrl derivable from malformed ADO URL (empty string)
        const result = await ProviderFactory.createPullRequestsService(
            'https://dev.azure.com/',
            config,
        );
        expect(result).toEqual({ error: 'no-ado-credentials' });
    });

    it('passes parsed repo name to createAdoPullRequestsAdapter (regression: workspace ID bug)', async () => {
        (resolveAdoAccessTokenValue as ReturnType<typeof vi.fn>).mockResolvedValue('bearer-token-xyz');
        const config: ProvidersFileConfig = { providers: {} };
        await ProviderFactory.createPullRequestsService(
            'https://dev.azure.com/org/proj/_git/MyRepo',
            config,
        );
        expect(createAdoPullRequestsAdapter).toHaveBeenCalledWith(
            expect.objectContaining({ repo: 'MyRepo' }),
        );
    });

    it('passes dataDir to shared resolver', async () => {
        (resolveAdoAccessTokenValue as ReturnType<typeof vi.fn>).mockResolvedValue('bearer-token');
        const config: ProvidersFileConfig = { providers: {} };
        await ProviderFactory.createPullRequestsService(
            'https://dev.azure.com/org/proj/_git/repo',
            config,
            { dataDir: '/custom/data' },
        );
        expect(resolveAdoAccessTokenValue).toHaveBeenCalledWith({ dataDir: '/custom/data' });
    });

    it('resolves the token-bound ADO user ID lazily, only when the adapter needs it', async () => {
        (resolveAdoAccessTokenValue as ReturnType<typeof vi.fn>).mockResolvedValue('bearer-token');
        (getOrResolveAdoUserId as ReturnType<typeof vi.fn>).mockResolvedValue('ado-guid-123');
        const config: ProvidersFileConfig = { providers: {} };
        await ProviderFactory.createPullRequestsService('https://dev.azure.com/org/proj/_git/repo', config);
        expect(getOrResolveAdoUserId).not.toHaveBeenCalled();
        const { currentUserId } = vi.mocked(createAdoPullRequestsAdapter).mock.calls[0][0];
        expect(typeof currentUserId).toBe('function');
        await expect((currentUserId as () => Promise<string>)()).resolves.toBe('ado-guid-123');
        expect(getOrResolveAdoUserId).toHaveBeenCalledWith('https://dev.azure.com/org', 'bearer-token');
    });

    it('reuses one service per remote and token, and builds a new one for a new token', async () => {
        const resolveToken = resolveAdoAccessTokenValue as ReturnType<typeof vi.fn>;
        resolveToken.mockResolvedValue('bearer-token');
        const config: ProvidersFileConfig = { providers: {} };
        const remote = 'https://dev.azure.com/org/proj/_git/repo';
        const first = await ProviderFactory.createPullRequestsService(remote, config);
        expect(await ProviderFactory.createPullRequestsService(remote, config)).toBe(first);
        expect(await ProviderFactory.createPullRequestsService('https://dev.azure.com/org/proj/_git/other', config)).not.toBe(first);
        resolveToken.mockResolvedValue('renewed-token');
        expect(await ProviderFactory.createPullRequestsService(remote, config)).not.toBe(first);
        expect(createAdoPullRequestsAdapter).toHaveBeenCalledTimes(3);
    });

    it('reuses one GitHub service per repo and token', async () => {
        const config: ProvidersFileConfig = { providers: { github: { token: 'gh-token' } } };
        const first = await ProviderFactory.createPullRequestsService('https://github.com/org/repo.git', config);
        expect(await ProviderFactory.createPullRequestsService('git@github.com:org/repo.git', config)).toBe(first);
        const rotated: ProvidersFileConfig = { providers: { github: { token: 'gh-token-2' } } };
        expect(await ProviderFactory.createPullRequestsService('https://github.com/org/repo.git', rotated)).not.toBe(first);
    });
});
