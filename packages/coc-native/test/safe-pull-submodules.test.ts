import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BranchService, checkSafePull, runSafePull, setGitNetworkEnvProvider } from '../src';

describe('pulling repositories with submodules', () => {
    let root: string;
    let work: string;
    let author: string;
    let subAuthor: string;
    const subPath = 'libs/sdk';
    const git = (cwd: string, ...args: string[]) =>
        execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
    const identity = (dir: string) => {
        git(dir, 'config', 'user.name', 'Test');
        git(dir, 'config', 'user.email', 'test@example.com');
        git(dir, 'config', 'commit.gpgsign', 'false');
    };
    const commit = (dir: string, name: string, content: string) => {
        fs.writeFileSync(path.join(dir, name), content);
        git(dir, 'add', '--', name);
        git(dir, 'commit', '-qm', content);
    };
    const advance = () => {
        commit(subAuthor, 'tracked.txt', 'second');
        git(subAuthor, 'push', '-q');
        git(path.join(author, subPath), 'fetch', '-q', 'origin');
        git(path.join(author, subPath), 'merge', '--ff-only', 'origin/main');
        git(author, 'add', subPath);
        git(author, 'commit', '-qm', 'move submodule');
        git(author, 'push', '-q');
    };
    const fetchSubmodule = () => git(path.join(work, subPath), 'fetch', '-q', 'origin');

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pull-submodules-')));
        const subRemote = path.join(root, 'sub.git');
        const remote = path.join(root, 'super.git');
        git(root, 'init', '-q', '--bare', '-b', 'main', subRemote);
        git(root, 'clone', '-q', subRemote, 'sub-author');
        subAuthor = path.join(root, 'sub-author');
        identity(subAuthor);
        commit(subAuthor, 'tracked.txt', 'first');
        git(subAuthor, 'push', '-q', '-u', 'origin', 'main');

        git(root, 'init', '-q', '--bare', '-b', 'main', remote);
        git(root, 'clone', '-q', remote, 'author');
        author = path.join(root, 'author');
        identity(author);
        git(author, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subRemote, subPath);
        git(author, 'commit', '-qm', 'add submodule');
        git(author, 'push', '-q', '-u', 'origin', 'main');

        git(root, 'clone', '-q', remote, 'work');
        work = path.join(root, 'work');
        identity(work);
        git(work, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--', subPath);
    });

    afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

    it('updates a moved submodule and allows the next unattended pull', async () => {
        advance();
        fetchSubmodule();
        expect(await checkSafePull(work)).toBeUndefined();
        expect((await runSafePull(work)).result.outcome).toBe('success');
        expect(git(path.join(work, subPath), 'rev-parse', 'HEAD')).toBe(git(subAuthor, 'rev-parse', 'HEAD'));
        expect(await checkSafePull(work)).toBeUndefined();
        expect((await runSafePull(work)).result.outcome).toBe('success');
    });

    it('repairs a clean stale submodule before the dirty check', async () => {
        advance();
        fetchSubmodule();
        git(work, 'pull', '--ff-only');
        expect(await checkSafePull(work)).toBeUndefined();
        expect(git(path.join(work, subPath), 'rev-parse', 'HEAD')).toBe(git(subAuthor, 'rev-parse', 'HEAD'));
        expect((await runSafePull(work)).result.outcome).toBe('success');
    });

    it('fetches a missing recorded commit when repairing a stuck repository', async () => {
        advance();
        git(work, '-c', 'fetch.recurseSubmodules=false', 'pull', '--ff-only');
        expect(await checkSafePull(work)).toBeUndefined();
        expect(git(path.join(work, subPath), 'rev-parse', 'HEAD')).toBe(git(subAuthor, 'rev-parse', 'HEAD'));
        expect((await runSafePull(work)).result.outcome).toBe('success');
    });

    it('does not fetch with ambient credentials when account resolution fails', async () => {
        advance();
        git(work, '-c', 'fetch.recurseSubmodules=false', 'pull', '--ff-only');
        const before = git(path.join(work, subPath), 'rev-parse', 'HEAD');
        setGitNetworkEnvProvider(async () => { throw new Error('account unavailable'); });
        try {
            const skip = await checkSafePull(work);
            expect(skip?.outcome).toBe('skipped-dirty');
            expect(skip?.message).toContain(subPath);
            expect(git(path.join(work, subPath), 'rev-parse', 'HEAD')).toBe(before);
        } finally {
            setGitNetworkEnvProvider(undefined);
        }
        expect(await checkSafePull(work)).toBeUndefined();
    });

    it('updates and repairs initialized nested submodules', async () => {
        const remote = path.join(root, 'nested.git');
        git(root, 'init', '-q', '--bare', '-b', 'main', remote);
        git(root, 'clone', '-q', remote, 'nested-author');
        const nestedAuthor = path.join(root, 'nested-author');
        identity(nestedAuthor);
        commit(nestedAuthor, 'nested.txt', 'first');
        git(nestedAuthor, 'push', '-q', '-u', 'origin', 'main');
        git(subAuthor, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', remote, 'nested');
        git(subAuthor, 'commit', '-qm', 'add nested');
        git(subAuthor, 'push', '-q');

        const superChild = path.join(author, subPath);
        const workChild = path.join(work, subPath);
        const propagate = () => {
            git(superChild, 'fetch', '-q', 'origin');
            git(superChild, 'merge', '--ff-only', 'origin/main');
            git(author, 'add', subPath);
            git(author, 'commit', '-qm', 'move submodule');
            git(author, 'push', '-q');
            fetchSubmodule();
        };
        propagate();
        git(work, 'pull', '--ff-only');
        git(work, 'submodule', 'update', '--no-fetch', '--', subPath);
        git(workChild, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--', 'nested');

        const nested = path.join(workChild, 'nested');
        const advanceNested = (value: string) => {
            commit(nestedAuthor, 'nested.txt', value);
            git(nestedAuthor, 'push', '-q');
            git(path.join(subAuthor, 'nested'), 'fetch', '-q', 'origin');
            git(path.join(subAuthor, 'nested'), 'merge', '--ff-only', 'origin/main');
            git(subAuthor, 'add', 'nested');
            git(subAuthor, 'commit', '-qm', `move nested ${value}`);
            git(subAuthor, 'push', '-q');
            propagate();
            git(nested, 'fetch', '-q', 'origin');
        };
        advanceNested('second');
        expect((await runSafePull(work)).result.outcome).toBe('success');
        expect(git(nested, 'rev-parse', 'HEAD')).toBe(git(nestedAuthor, 'rev-parse', 'HEAD'));

        advanceNested('third');
        git(work, 'pull', '--ff-only');
        git(work, 'submodule', 'update', '--no-fetch', '--', subPath);
        expect(await checkSafePull(work)).toBeUndefined();
        expect(git(nested, 'rev-parse', 'HEAD')).toBe(git(nestedAuthor, 'rev-parse', 'HEAD'));

        fs.writeFileSync(path.join(nested, 'nested.txt'), 'local nested edit');
        const skip = await checkSafePull(work);
        expect(skip?.outcome).toBe('skipped-dirty');
        expect(skip?.message).toBe(`Skipped: uncommitted changes in submodule(s): ${subPath}/nested.`);
        expect(fs.readFileSync(path.join(nested, 'nested.txt'), 'utf8')).toBe('local nested edit');
    });

    it('names a changed submodule and leaves its edits alone', async () => {
        fs.writeFileSync(path.join(work, subPath, 'tracked.txt'), 'local edit');
        const skip = await checkSafePull(work);
        expect(skip?.outcome).toBe('skipped-dirty');
        expect(skip?.message).toBe(`Skipped: uncommitted changes in submodule(s): ${subPath}.`);
        expect(fs.readFileSync(path.join(work, subPath, 'tracked.txt'), 'utf8')).toBe('local edit');
    });

    it('leaves a submodule with an unpushed commit alone after a manual pull', async () => {
        const child = path.join(work, subPath);
        identity(child);
        commit(child, 'tracked.txt', 'local commit');
        const localHead = git(child, 'rev-parse', 'HEAD');
        advance();
        fetchSubmodule();
        const result = await new BranchService().pullCurrentBranch(work);
        expect(result.success).toBe(true);
        expect(JSON.stringify(result)).toContain(subPath);
        expect(git(child, 'rev-parse', 'HEAD')).toBe(localHead);
    });

    it('silently keeps a newer published checkout when the recorded commit is unchanged', async () => {
        const child = path.join(work, subPath);
        commit(subAuthor, 'tracked.txt', 'newer');
        git(subAuthor, 'push', '-q');
        fetchSubmodule();
        git(child, 'merge', '--ff-only', 'origin/main');
        const newer = git(child, 'rev-parse', 'HEAD');
        commit(author, 'other.txt', 'unrelated');
        git(author, 'push', '-q');

        const result = await new BranchService().pullCurrentBranch(work);
        expect(result.success).toBe(true);
        expect(result.output).toBeUndefined();
        expect(git(child, 'rev-parse', 'HEAD')).toBe(newer);
        expect(git(work, 'rev-parse', 'HEAD')).toBe(git(author, 'rev-parse', 'HEAD'));
    });

    it('reports a newer published checkout when the recorded commit changes elsewhere', async () => {
        const child = path.join(work, subPath);
        const previous = git(subAuthor, 'rev-parse', 'HEAD');
        commit(subAuthor, 'tracked.txt', 'newer');
        git(subAuthor, 'push', '-q');
        fetchSubmodule();
        git(child, 'merge', '--ff-only', 'origin/main');
        const newer = git(child, 'rev-parse', 'HEAD');
        const tree = git(subAuthor, 'rev-parse', `${previous}^{tree}`);
        const other = git(subAuthor, 'commit-tree', tree, '-p', previous, '-m', 'other branch');
        git(subAuthor, 'push', '-q', 'origin', `${other}:refs/heads/other`);
        git(author, 'update-index', '--cacheinfo', `160000,${other},${subPath}`);
        git(author, 'commit', '-qm', 'move submodule elsewhere');
        git(author, 'push', '-q');
        fetchSubmodule();

        const result = await new BranchService().pullCurrentBranch(work);
        expect(result.success).toBe(true);
        expect(result.output).toContain(subPath);
        expect(result.output).toContain(newer.slice(0, 7));
        expect(git(child, 'rev-parse', 'HEAD')).toBe(newer);
        expect(git(work, 'rev-parse', 'HEAD')).toBe(git(author, 'rev-parse', 'HEAD'));
        const next = await new BranchService().pullCurrentBranch(work);
        expect(next.success).toBe(true);
        expect(next.output).toBeUndefined();
        expect(git(child, 'rev-parse', 'HEAD')).toBe(newer);
    });

    it('moves a checkout that matched the old recorded commit to another branch', async () => {
        const child = path.join(work, subPath);
        const tree = git(subAuthor, 'rev-parse', 'HEAD^{tree}');
        const other = git(subAuthor, 'commit-tree', tree, '-m', 'unrelated branch');
        git(subAuthor, 'push', '-q', 'origin', `${other}:refs/heads/other`);
        git(author, 'update-index', '--cacheinfo', `160000,${other},${subPath}`);
        git(author, 'commit', '-qm', 'move submodule to another branch');
        git(author, 'push', '-q');
        fetchSubmodule();

        const result = await new BranchService().pullCurrentBranch(work);
        expect(result.success).toBe(true);
        expect(result.output).toBeUndefined();
        expect(git(child, 'rev-parse', 'HEAD')).toBe(other);
    });

    it('moves a checkout behind both the old and new recorded commits', async () => {
        const child = path.join(work, subPath);
        advance();
        fetchSubmodule();
        git(work, '-c', 'fetch.recurseSubmodules=false', 'pull', '--ff-only');
        commit(subAuthor, 'tracked.txt', 'third');
        git(subAuthor, 'push', '-q');
        git(path.join(author, subPath), 'fetch', '-q', 'origin');
        git(path.join(author, subPath), 'merge', '--ff-only', 'origin/main');
        git(author, 'add', subPath);
        git(author, 'commit', '-qm', 'move submodule again');
        git(author, 'push', '-q');
        fetchSubmodule();

        const result = await new BranchService().pullCurrentBranch(work);
        expect(result.success).toBe(true);
        expect(result.output).toBeUndefined();
        expect(git(child, 'rev-parse', 'HEAD')).toBe(git(subAuthor, 'rev-parse', 'HEAD'));
    });

    it('names a submodule with an unpushed commit in a dirty skip', async () => {
        const child = path.join(work, subPath);
        identity(child);
        commit(child, 'tracked.txt', 'local commit');
        const before = git(child, 'rev-parse', 'HEAD');
        const skip = await checkSafePull(work);
        expect(skip?.outcome).toBe('skipped-dirty');
        expect(skip?.message).toContain(subPath);
        expect(git(child, 'rev-parse', 'HEAD')).toBe(before);
    });

    it('reports a dirty submodule without overwriting it after a manual pull', async () => {
        const child = path.join(work, subPath);
        fs.writeFileSync(path.join(child, 'tracked.txt'), 'local edit');
        advance();
        fetchSubmodule();
        const result = await new BranchService().pullCurrentBranch(work);
        expect(result.success).toBe(true);
        expect(result.output).toContain(subPath);
        expect(fs.readFileSync(path.join(child, 'tracked.txt'), 'utf8')).toBe('local edit');
    });

    it('does not overwrite ignored files when updating a submodule', async () => {
        const child = path.join(work, subPath);
        const excludes = path.join(root, 'excludes');
        fs.writeFileSync(excludes, 'ignored.txt\n');
        git(child, 'config', 'core.excludesFile', excludes);
        fs.writeFileSync(path.join(child, 'ignored.txt'), 'local data');
        commit(subAuthor, 'ignored.txt', 'upstream data');
        git(subAuthor, 'push', '-q');
        git(path.join(author, subPath), 'fetch', '-q', 'origin');
        git(path.join(author, subPath), 'merge', '--ff-only', 'origin/main');
        git(author, 'add', subPath);
        git(author, 'commit', '-qm', 'move submodule');
        git(author, 'push', '-q');
        fetchSubmodule();
        const result = await new BranchService().pullCurrentBranch(work);
        expect(result.success).toBe(true);
        expect(result.output).toContain(subPath);
        expect(fs.readFileSync(path.join(child, 'ignored.txt'), 'utf8')).toBe('local data');
    });

    it('updates past unrelated ignored files even when the target needs fetching', async () => {
        const child = path.join(work, subPath);
        const excludes = path.join(root, 'excludes');
        fs.writeFileSync(excludes, 'build-output.txt\n');
        git(child, 'config', 'core.excludesFile', excludes);
        fs.writeFileSync(path.join(child, 'build-output.txt'), 'local build');
        advance();
        const { result } = await runSafePull(work);
        expect(result.outcome).toBe('success');
        expect(result.message).toBeUndefined();
        expect(git(child, 'rev-parse', 'HEAD')).toBe(git(subAuthor, 'rev-parse', 'HEAD'));
        expect(fs.readFileSync(path.join(child, 'build-output.txt'), 'utf8')).toBe('local build');
    });

    it('reports an unavailable submodule without failing a successful pull', async () => {
        advance();
        git(work, 'config', 'fetch.recurseSubmodules', 'false');
        git(path.join(work, subPath), 'remote', 'set-url', 'origin', path.join(root, 'missing.git'));
        const { result, job } = await runSafePull(work);
        expect(result.outcome).toBe('success');
        expect(job.success).toBe(true);
        expect(result.message).toContain(subPath);
        expect(git(work, 'rev-parse', 'HEAD')).toBe(git(author, 'rev-parse', 'HEAD'));
    });

    it('does not repair a stale submodule when another tracked file is changed', async () => {
        advance();
        fetchSubmodule();
        git(work, 'pull', '--ff-only');
        fs.writeFileSync(path.join(work, 'local.txt'), 'tracked');
        git(work, 'add', 'local.txt');
        const child = path.join(work, subPath);
        const before = git(child, 'rev-parse', 'HEAD');
        expect((await checkSafePull(work))?.outcome).toBe('skipped-dirty');
        expect(git(child, 'rev-parse', 'HEAD')).toBe(before);
    });

    it('does not initialize an unpopulated submodule', async () => {
        git(work, 'submodule', 'deinit', '-f', '--', subPath);
        advance();
        expect((await runSafePull(work)).result.outcome).toBe('success');
        expect(fs.existsSync(path.join(work, subPath, '.git'))).toBe(false);
    });
});
