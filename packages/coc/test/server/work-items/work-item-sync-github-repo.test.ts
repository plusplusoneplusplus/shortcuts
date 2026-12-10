import { describe, expect, it } from 'vitest';
import { detectWorkItemSyncProviderFromRemoteUrl } from '../../../src/server/work-items/work-item-sync-provider';
import {
    parseGitHubRemoteUrl,
    resolveGitHubWorkItemSyncRepo,
} from '../../../src/server/work-items/work-item-sync-github-repo';

describe('work item GitHub sync repo detection', () => {
    it.each([
        'https://github.example/octo-org/octo-repo.git',
        'git@github.example:octo-org/octo-repo.git',
        'ssh://git@github.example/octo-org/octo-repo.git',
    ])('accepts enterprise remotes only for the explicitly selected host: %s', async remoteUrl => {
        expect(parseGitHubRemoteUrl(remoteUrl)).toBeUndefined();
        expect(detectWorkItemSyncProviderFromRemoteUrl(remoteUrl)).toBeUndefined();
        expect(detectWorkItemSyncProviderFromRemoteUrl(remoteUrl, 'github.example')).toBe('github');
        const resolved = await resolveGitHubWorkItemSyncRepo({
            workspace: { remoteUrl },
            preferences: { workItems: { sync: { github: { host: 'GITHUB.EXAMPLE', login: 'selected-account' } } } },
        });
        expect(resolved).toMatchObject({
            available: true, url: 'https://github.example/octo-org/octo-repo',
            owner: 'octo-org', repo: 'octo-repo', login: 'selected-account',
        });
    });

    it.each(['', 'https://github.example', 'github.example/api', 'github.example:443', 'user@github.example'])(
        'rejects invalid host selection without falling back to github.com: %s', async host => {
            const readOriginRemote = () => { throw new Error('must not read origin for invalid settings'); };
            expect(await resolveGitHubWorkItemSyncRepo({
                workspace: { remoteUrl: 'https://github.com/octo-org/octo-repo.git' },
                preferences: { workItems: { sync: { github: { host, login: 'selected-account' } } } },
                readOriginRemote,
            })).toEqual({ available: false, provider: 'github', reason: 'invalid-host' });
        },
    );

    it('classifies supported work item sync providers from repo remote URL forms', () => {
        expect(detectWorkItemSyncProviderFromRemoteUrl('https://github.com/octo-org/octo-repo.git')).toBe('github');
        expect(detectWorkItemSyncProviderFromRemoteUrl('git@github.com:octo-org/octo-repo.git')).toBe('github');
        expect(detectWorkItemSyncProviderFromRemoteUrl('ssh://git@github.com/octo-org/octo-repo.git')).toBe('github');
        expect(detectWorkItemSyncProviderFromRemoteUrl('https://dev.azure.com/octo-org/Project/_git/octo-repo')).toBe('azure-boards');
        expect(detectWorkItemSyncProviderFromRemoteUrl('git@ssh.dev.azure.com:v3/octo-org/Project/octo-repo')).toBe('azure-boards');
        expect(detectWorkItemSyncProviderFromRemoteUrl('https://octo-org.visualstudio.com/Project/_git/octo-repo')).toBe('azure-boards');
        expect(detectWorkItemSyncProviderFromRemoteUrl('https://example.com/octo-org/octo-repo.git')).toBeUndefined();
        expect(detectWorkItemSyncProviderFromRemoteUrl(undefined)).toBeUndefined();
    });

    it('parses common GitHub origin remote URL forms', () => {
        expect(parseGitHubRemoteUrl('https://github.com/octo-org/octo-repo.git')).toEqual({
            owner: 'octo-org',
            repo: 'octo-repo',
            url: 'https://github.com/octo-org/octo-repo',
        });
        expect(parseGitHubRemoteUrl('git@github.com:octo-org/octo-repo.git')).toEqual({
            owner: 'octo-org',
            repo: 'octo-repo',
            url: 'https://github.com/octo-org/octo-repo',
        });
        expect(parseGitHubRemoteUrl('ssh://git@github.com/octo-org/octo-repo.git')).toEqual({
            owner: 'octo-org',
            repo: 'octo-repo',
            url: 'https://github.com/octo-org/octo-repo',
        });
    });

    it('defaults owner and repo from the workspace git origin remote', async () => {
        const result = await resolveGitHubWorkItemSyncRepo({
            workspace: { rootPath: '/repo' },
            readOriginRemote: () => 'https://github.com/octo-org/octo-repo.git',
        });

        expect(result).toEqual({
            available: true,
            provider: 'github',
            owner: 'octo-org',
            repo: 'octo-repo',
            url: 'https://github.com/octo-org/octo-repo',
            source: 'origin',
        });
    });

    it('returns a clear unavailable result when origin is missing', async () => {
        const result = await resolveGitHubWorkItemSyncRepo({
            workspace: { rootPath: '/repo' },
            readOriginRemote: () => undefined,
        });

        expect(result).toEqual({
            available: false,
            provider: 'github',
            reason: 'missing-origin',
        });
    });

    it('uses the workspace preference override for non-standard remotes', async () => {
        const result = await resolveGitHubWorkItemSyncRepo({
            workspace: { rootPath: '/repo' },
            preferences: {
                workItems: {
                    sync: {
                        github: {
                            owner: 'override-org',
                            repo: 'override-repo',
                        },
                    },
                },
            },
            readOriginRemote: () => 'ssh://git@example.com/non/github.git',
        });

        expect(result).toEqual({
            available: true,
            provider: 'github',
            owner: 'override-org',
            repo: 'override-repo',
            url: 'https://github.com/override-org/override-repo',
            source: 'preference',
        });
    });

    it('rejects incomplete preference overrides rather than falling back silently', async () => {
        const result = await resolveGitHubWorkItemSyncRepo({
            workspace: { rootPath: '/repo' },
            preferences: {
                workItems: {
                    sync: {
                        github: {
                            owner: 'override-org',
                        },
                    },
                },
            },
            readOriginRemote: () => 'https://github.com/octo-org/octo-repo.git',
        });

        expect(result).toEqual({
            available: false,
            provider: 'github',
            reason: 'incomplete-preference',
        });
    });
});
