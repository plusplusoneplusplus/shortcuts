import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { forgetGitReads, readGit } from '../src/git-reads';

interface RenameCase { name: string; oldPath: string; path: string; base: string; head: string; changes: number }
const cases: RenameCase[] = JSON.parse(readFileSync(join(__dirname, '../rust/core/tests/fixtures/git_reads/renames.json'), 'utf8'));

describe.each(['staged', 'unstaged'])('%s working-tree renames', stage => {
    it.each(cases)('$name', async scenario => {
        const rootPath = realpathSync(mkdtempSync(join(tmpdir(), 'git-rename-')));
        const repo = { id: rootPath, rootPath };
        const git = (...args: string[]) => execFileSync('git', args, { cwd: rootPath, stdio: 'pipe' });
        try {
            git('init', '-q');
            git('config', 'user.name', 'Test');
            git('config', 'user.email', 'test@example.com');
            git('config', 'commit.gpgsign', 'false');
            git('config', 'core.autocrlf', 'false');
            git('config', 'core.quotepath', 'false');
            writeFileSync(join(rootPath, scenario.oldPath), scenario.base);
            git('add', '--', scenario.oldPath);
            git('commit', '-qm', 'Initial');
            if (stage === 'staged') git('mv', '--', scenario.oldPath, scenario.path);
            else renameSync(join(rootPath, scenario.oldPath), join(rootPath, scenario.path));
            writeFileSync(join(rootPath, scenario.path), scenario.head);
            if (stage === 'staged') git('add', '--', scenario.path);
            else git('add', '-N', '--', scenario.path);

            const status = await readGit(repo, 'changes', { refresh: true });
            const change = status.changes.find(row => row.filePath === join(rootPath, scenario.path) && row.stage === stage);
            expect(change).toMatchObject({ status: 'R', oldPath: join(rootPath, scenario.oldPath), additions: scenario.changes, deletions: scenario.changes });
            for (const full of [false, true]) {
                const { diff, truncated } = await readGit(repo, 'workingTreeFileDiff', {
                    path: scenario.path, oldPath: scenario.oldPath, stage, full,
                });
                expect(diff).toContain(`rename from ${scenario.oldPath}`);
                expect(diff).toContain(`rename to ${scenario.path}`);
                expect(diff).not.toContain('new file mode');
                expect(truncated).toBeUndefined();
                expect(diff.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++'))).toHaveLength(scenario.changes);
                expect(diff.split('\n').filter(line => line.startsWith('-') && !line.startsWith('---'))).toHaveLength(scenario.changes);
                if (scenario.changes) expect(diff).toContain(scenario.base.includes('\r') ? '-b\r\n+c\r' : '-b\n+c');
                else expect(diff).not.toContain('@@');
            }
        } finally {
            forgetGitReads(repo.id);
            rmSync(rootPath, { recursive: true, force: true });
        }
    });
});
