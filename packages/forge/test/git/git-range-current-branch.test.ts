/**
 * `GitRangeService.getCurrentBranch` reads as `HEAD` where the CLI printed it.
 * (Moved here from the branch service's read tests when that service moved to
 * coc-native.)
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';

import { GitRangeService } from '../../src/git/git-range-service';

const roots: string[] = [];

function git(repo: string, ...args: string[]): string {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf-8' });
}

afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('GitRangeService.getCurrentBranch', () => {
    it('reads as HEAD on a detached head and on an unborn branch', async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-range-branch-name-')));
        roots.push(root);
        const repo = path.join(root, 'repo');
        fs.mkdirSync(repo);
        git(repo, 'init', '--initial-branch=main');
        git(repo, 'config', 'user.email', 'ralph@example.com');
        git(repo, 'config', 'user.name', 'Ralph');
        git(repo, 'config', 'commit.gpgsign', 'false');
        fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-m', 'initial commit');

        const range = new GitRangeService();
        expect(await range.getCurrentBranch(repo)).toBe('main');

        git(repo, 'checkout', '--detach', git(repo, 'rev-parse', 'HEAD').trim());
        expect(await range.getCurrentBranch(repo)).toBe('HEAD');

        const unborn = path.join(root, 'unborn');
        fs.mkdirSync(unborn);
        git(unborn, 'init', '--initial-branch=main');
        expect(await range.getCurrentBranch(unborn)).toBe('HEAD');
    });
});
