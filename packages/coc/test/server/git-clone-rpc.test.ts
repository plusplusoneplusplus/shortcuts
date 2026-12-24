/**
 * Tests for GitService Run{clone} (the clone dialog) against real repositories.
 *
 * The clone runs in the native addon now, so there is no `child_process.execFile`
 * left to mock and asserting "which child was spawned" would be asserting an
 * implementation that no longer exists. Every case below clones a real local
 * repository into a real temp directory instead — a clone from a filesystem
 * path needs no network, so it exercises the whole RPC end to end.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Code, ConnectError } from '@connectrpc/connect';
import { execGitAsync, gitCloneArgs } from '@plusplusoneplusplus/coc-native';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { gitRpcContext } from './helpers/git-rest-routes';

describe('GitService Run{clone}', () => {
    const { rpc } = gitRpcContext({ store: createMockProcessStore() } as never);
    const clone = async (v: { url: string; parentDir: string; dirName?: string }) =>
        ({ clonedPath: (await rpc.run({ repoId: '', op: { case: 'clone', value: { url: v.url, parentDir: v.parentDir, dirName: v.dirName ?? '' } } })).clonedPath });
    let tmpDir: string;
    let sourceRepo: string;
    let parentDir: string;

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-route-'));
        // A source repository named without a `.git` suffix, so the directory
        // name the route derives from the URL is the directory git itself picks.
        sourceRepo = path.join(tmpDir, 'origin-repo');
        parentDir = path.join(tmpDir, 'parent');
        fs.mkdirSync(sourceRepo, { recursive: true });
        fs.mkdirSync(parentDir, { recursive: true });
        await execGitAsync(['init', '-q', '-b', 'main', '.'], sourceRepo);
        fs.writeFileSync(path.join(sourceRepo, 'README.md'), '# origin\n', 'utf-8');
        await execGitAsync(['add', '-A'], sourceRepo);
        await execGitAsync(
            ['-c', 'user.email=t@example.com', '-c', 'user.name=Test', 'commit', '-m', 'initial'],
            sourceRepo,
        );
    });

    afterEach(() => {
        // Best effort: on Windows a just-exited git child's handle can outlive
        // the call that spawned it, and the delete then fails with EPERM over a
        // temp directory the OS reclaims on its own.
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
        } catch {
            // Reclaimed with the temp root; never worth a red suite.
        }
    });

    it('clones a repository into the parent directory and returns the cloned path', async () => {
        const res = await clone({ url: sourceRepo, parentDir });

        expect(res).toEqual({ clonedPath: path.join(parentDir, 'origin-repo') });
        // The path the route reports is where git actually put the clone.
        expect(fs.readFileSync(path.join(parentDir, 'origin-repo', 'README.md'), 'utf-8')).toBe('# origin\n');
        expect(fs.existsSync(path.join(parentDir, 'origin-repo', '.git'))).toBe(true);
    });

    it('uses a custom dirName when provided, passing it to git and returning the custom cloned path', async () => {
        const res = await clone({ url: sourceRepo, parentDir, dirName: 'repo-2' });

        expect(res).toEqual({ clonedPath: path.join(parentDir, 'repo-2') });
        expect(fs.existsSync(path.join(parentDir, 'repo-2', 'README.md'))).toBe(true);
        // The URL-derived name was not used.
        expect(fs.existsSync(path.join(parentDir, 'origin-repo'))).toBe(false);
    });

    it('falls back to the URL-derived name when dirName is blank', async () => {
        const res = await clone({ url: sourceRepo, parentDir, dirName: '   ' });

        expect(res).toEqual({ clonedPath: path.join(parentDir, 'origin-repo') });
        expect(fs.existsSync(path.join(parentDir, 'origin-repo', 'README.md'))).toBe(true);
    });

    it('resolves a relative parentDir against the server process directory', async () => {
        const relative = path.relative(process.cwd(), parentDir);
        const res = await clone({ url: sourceRepo, parentDir: relative });

        expect(res).toEqual({ clonedPath: path.join(parentDir, 'origin-repo') });
    });

    it('surfaces git clone failures in the error message', async () => {
        const missing = path.join(tmpDir, 'not-a-repo');
        const err = await rpc.run({ repoId: '', op: { case: 'clone', value: { url: missing, parentDir, dirName: '' } } }).catch(e => e as ConnectError);

        expect(err).toBeInstanceOf(ConnectError);
        expect(err.code).toBe(Code.Internal);
        // The native runner's wording, which the clone dialog shows verbatim.
        expect(err.rawMessage).toContain(`git clone -- ${missing} failed:`);
        // git's own wording for the same missing source, which is not the same
        // sentence everywhere: `does not exist` on Linux and macOS, `does not
        // appear to be a git repository` on Windows. What this pins is that
        // git's reason reaches the message, not which of the two it is.
        expect(err.rawMessage).toMatch(/does not exist|does not appear to be a git repository/);
    });

    it('reports a destination that already exists rather than overwriting it', async () => {
        fs.mkdirSync(path.join(parentDir, 'origin-repo'), { recursive: true });
        fs.writeFileSync(path.join(parentDir, 'origin-repo', 'keep.txt'), 'mine', 'utf-8');

        await expect(clone({ url: sourceRepo, parentDir })).rejects.toThrow(/already exists/);
        expect(fs.readFileSync(path.join(parentDir, 'origin-repo', 'keep.txt'), 'utf-8')).toBe('mine');
    });

    it('validates required fields before running git', async () => {
        const err = await rpc.run({ repoId: '', op: { case: 'clone', value: { url: '   ', parentDir: '', dirName: '' } } }).catch(e => e as ConnectError);

        expect(err).toBeInstanceOf(ConnectError);
        expect(err.code).toBe(Code.InvalidArgument);
        expect(err.rawMessage).toBe('url and parent_dir are required');
    });

    it('refuses a URL that git would read as an option, before running git', async () => {
        const err = await clone({ url: ' --version', parentDir }).catch(e => e);
        expect(err).toBeInstanceOf(ConnectError);
        expect(err.code).toBe(Code.InvalidArgument);
        expect(err.rawMessage).toBe('The repository URL must not start with "-"');
        expect(fs.readdirSync(parentDir)).toEqual([]);
    });

    it('takes a folder name that starts with a dash as a name', async () => {
        const res = await clone({ url: sourceRepo, parentDir, dirName: '-notes' });
        expect(res).toEqual({ clonedPath: path.join(parentDir, '-notes') });
        expect(fs.existsSync(path.join(parentDir, '-notes', 'README.md'))).toBe(true);
    });

    it.each([
        'https://github.com/owner/repo.git',
        'ssh://git@example.com:2222/owner/repo.git',
        'git@github.com:owner/repo.git',
        'my-host:repos/repo',
    ])('passes %s to git unchanged', url => {
        expect(gitCloneArgs(` ${url} `)).toEqual(['clone', '--', url]);
        expect(gitCloneArgs(url, 'copy')).toEqual(['clone', '--', url, 'copy']);
    });
});
