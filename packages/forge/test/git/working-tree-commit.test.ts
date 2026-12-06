/**
 * `WorkingTreeService.getCommitContext` / `commitChanges` against real repos.
 *
 * Smart commit: anything staged → commit the index only; nothing staged →
 * stage everything (untracked included) and commit it.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';

import { WorkingTreeService, workingTreeCommitMode } from '../../src/git/working-tree-service';

const service = new WorkingTreeService();
const repos: string[] = [];

function git(repo: string, ...args: string[]): string {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf-8' });
}

function makeRepo(): string {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-worktree-commit-')));
    repos.push(repo);
    git(repo, 'init', '--initial-branch=main');
    git(repo, 'config', 'user.email', 'ralph@example.com');
    git(repo, 'config', 'user.name', 'Ralph');
    git(repo, 'config', 'commit.gpgsign', 'false');
    git(repo, 'config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    fs.writeFileSync(path.join(repo, 'other.txt'), 'other\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'initial commit');
    return repo;
}

function porcelain(repo: string): string[] {
    return git(repo, 'status', '--porcelain').split('\n').map(line => line.replace(/\r$/, '')).filter(Boolean).sort();
}

function headFiles(repo: string): string[] {
    return git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n').map(line => line.trim()).filter(Boolean).sort();
}

afterAll(() => {
    for (const repo of repos) fs.rmSync(repo, { recursive: true, force: true });
});

describe('workingTreeCommitMode', () => {
    it('is staged when any row is staged, else all', () => {
        expect(workingTreeCommitMode([{ stage: 'unstaged' }, { stage: 'staged' }])).toBe('staged');
        expect(workingTreeCommitMode([{ stage: 'unstaged' }, { stage: 'untracked' }])).toBe('all');
        expect(workingTreeCommitMode([])).toBe('all');
    });
});

describe('WorkingTreeService.getCommitContext', () => {
    it('describes only staged changes when something is staged', async () => {
        const repo = makeRepo();
        fs.writeFileSync(path.join(repo, 'README.md'), 'hello staged\n');
        git(repo, 'add', 'README.md');
        fs.writeFileSync(path.join(repo, 'other.txt'), 'other unstaged\n');
        fs.writeFileSync(path.join(repo, 'new.txt'), 'brand new\n');

        const context = await service.getCommitContext(repo);
        expect(context.mode).toBe('staged');
        expect(context.files.map(f => path.basename(f.filePath))).toEqual(['README.md']);
        expect(context.diff).toContain('+hello staged');
        expect(context.diff).not.toContain('other unstaged');
        expect(context.diff).not.toContain('brand new');
    });

    it('describes every change, untracked content included, when nothing is staged', async () => {
        const repo = makeRepo();
        fs.writeFileSync(path.join(repo, 'other.txt'), 'other unstaged\n');
        fs.writeFileSync(path.join(repo, 'new.txt'), 'brand new\n');

        const context = await service.getCommitContext(repo);
        expect(context.mode).toBe('all');
        expect(context.files.map(f => path.basename(f.filePath)).sort()).toEqual(['new.txt', 'other.txt']);
        expect(context.diff).toContain('+other unstaged');
        expect(context.diff).toContain('diff --git a/new.txt b/new.txt');
        expect(context.diff).toContain('+brand new');
    });

    it('marks binary untracked files without dumping their bytes', async () => {
        const repo = makeRepo();
        fs.writeFileSync(path.join(repo, 'blob.bin'), Buffer.from([0, 1, 2, 0, 3]));
        const context = await service.getCommitContext(repo);
        expect(context.diff).toContain('diff --git a/blob.bin b/blob.bin');
        expect(context.diff).toContain('Binary file');
    });
});

describe('WorkingTreeService.commitChanges', () => {
    it('commits only staged files and leaves unstaged/untracked files dirty', async () => {
        const repo = makeRepo();
        fs.writeFileSync(path.join(repo, 'README.md'), 'hello staged\n');
        git(repo, 'add', 'README.md');
        fs.writeFileSync(path.join(repo, 'other.txt'), 'other unstaged\n');
        fs.writeFileSync(path.join(repo, 'new.txt'), 'brand new\n');

        const result = await service.commitChanges(repo, 'feat(readme): update greeting\r\n\r\nExplain why.');
        expect(result).toMatchObject({ success: true, mode: 'staged', fileCount: 1 });
        expect(result.hash).toBe(git(repo, 'rev-parse', 'HEAD').trim());
        expect(headFiles(repo)).toEqual(['README.md']);
        expect(porcelain(repo)).toEqual([' M other.txt', '?? new.txt']);
        expect(git(repo, 'log', '-1', '--format=%B').replace(/\r/g, '').trim())
            .toBe('feat(readme): update greeting\n\nExplain why.');
    });

    it('stages and commits everything, untracked included, when nothing is staged', async () => {
        const repo = makeRepo();
        fs.writeFileSync(path.join(repo, 'other.txt'), 'other unstaged\n');
        fs.writeFileSync(path.join(repo, 'new.txt'), 'brand new\n');
        fs.rmSync(path.join(repo, 'README.md'));

        const result = await service.commitChanges(repo, 'chore: sweep');
        expect(result).toMatchObject({ success: true, mode: 'all', fileCount: 3 });
        expect(headFiles(repo)).toEqual(['README.md', 'new.txt', 'other.txt']);
        expect(porcelain(repo)).toEqual([]);
    });

    it('passes shell metacharacters and leading dashes through verbatim', async () => {
        const repo = makeRepo();
        fs.writeFileSync(path.join(repo, 'new.txt'), 'x\n');
        const message = '--amend $(echo pwned) `id` "quoted" && rm -rf ;';
        const result = await service.commitChanges(repo, message);
        expect(result.success).toBe(true);
        expect(git(repo, 'log', '-1', '--format=%B').trim()).toBe(message);
        expect(git(repo, 'rev-list', '--count', 'HEAD').trim()).toBe('2');
    });

    it('rejects an empty message without touching the repo', async () => {
        const repo = makeRepo();
        fs.writeFileSync(path.join(repo, 'new.txt'), 'x\n');
        await expect(service.commitChanges(repo, '   \n ')).resolves.toEqual({ success: false, error: 'Commit message must not be empty' });
        expect(porcelain(repo)).toEqual(['?? new.txt']);
    });

    it('reports nothing to commit on a clean tree', async () => {
        const repo = makeRepo();
        await expect(service.commitChanges(repo, 'feat: x')).resolves.toEqual({ success: false, error: 'Nothing to commit' });
    });

    it('surfaces a failing pre-commit hook as an error', async () => {
        const repo = makeRepo();
        const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
        fs.writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n');
        fs.chmodSync(hook, 0o755);
        fs.writeFileSync(path.join(repo, 'README.md'), 'changed\n');
        git(repo, 'add', 'README.md');

        const result = await service.commitChanges(repo, 'fix: x');
        expect(result.success).toBe(false);
        expect(result.error).toContain('hook says no');
        expect(git(repo, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
    });
});
