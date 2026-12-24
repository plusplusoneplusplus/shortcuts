import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { GitService } from '@plusplusoneplusplus/coc-api';

const git = vi.hoisted(() => ({ clone: vi.fn(), args: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...(await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>()),
    defaultConfig: () => ({}),
    configSourceKeys: () => [],
    execGitAsync: git.clone,
    gitCloneArgs: git.args,
}));

import { GitHubRateLimitError, RuleError } from '@plusplusoneplusplus/coc-native';
import { cloneInto } from '../../src/server/git/git-clone';
import { registerGitService } from '../../src/server/rpc/git-service';
import { createMockProcessStore } from '../helpers/mock-process-store';

describe('clone rate limits', () => {
    const rpc = createClient(GitService, createRouterTransport(router =>
        registerGitService(router, { store: createMockProcessStore() })));
    beforeEach(() => {
        git.clone.mockReset();
        git.args.mockReset();
        git.args.mockImplementation((url: string, dirName: string) =>
            ['clone', '--', url, ...(dirName ? [dirName] : [])]);
    });

    it.each(['API rate limit exceeded for user ID 12345', 'The requested URL returned error: 429'])('sanitizes clone error %s', async message => {
        git.clone.mockRejectedValue(new Error(message));
        const error = await cloneInto({ url: 'https://github.com/example/repo.git', parentDir: '/tmp' }).catch(err => err);
        expect(error).toBeInstanceOf(GitHubRateLimitError);
        expect(error.message).not.toContain('12345');
        expect(git.clone).toHaveBeenCalledWith(
            ['clone', '--', 'https://github.com/example/repo.git'], expect.any(String), expect.any(Object),
        );
    });

    it('reports a sanitized rate limit from the clone RPC', async () => {
        git.clone.mockRejectedValue(new Error('API rate limit exceeded for user ID 12345'));
        const error = await rpc.run({ repoId: '', op: { case: 'clone', value: {
            url: 'https://github.com/example/repo.git', parentDir: '/tmp', dirName: '',
        } } }).catch(err => err);
        expect(error).toBeInstanceOf(ConnectError);
        expect(error.code).toBe(Code.ResourceExhausted);
        expect(error.rawMessage).toContain("GitHub's request limit");
        expect(error.rawMessage).not.toContain('12345');
    });

    it('reports invalid clone arguments without starting git', async () => {
        git.args.mockImplementation(() => { throw new RuleError(400, 'Invalid repository URL'); });
        const error = await rpc.run({ repoId: '', op: { case: 'clone', value: {
            url: '--version', parentDir: '/tmp', dirName: '',
        } } }).catch(err => err);
        expect(error).toBeInstanceOf(ConnectError);
        expect(error.code).toBe(Code.InvalidArgument);
        expect(error.rawMessage).toBe('Invalid repository URL');
        expect(git.clone).not.toHaveBeenCalled();
    });
});
