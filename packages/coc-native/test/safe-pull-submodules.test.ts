import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BranchService, checkSafePull, runSafePull } from '../src';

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

    it('names a changed submodule and leaves its edits alone', async () => {
        fs.writeFileSync(path.join(work, subPath, 'tracked.txt'), 'local edit');
        const skip = await checkSafePull(work);
        expect(skip?.outcome).toBe('skipped-dirty');
        expect(skip?.message).toContain(subPath);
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
