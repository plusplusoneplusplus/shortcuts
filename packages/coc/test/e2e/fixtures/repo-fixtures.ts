/**
 * Creates realistic on-disk repo structures that the server endpoints
 * (git-info, pipelines, tasks, fs/browse) can operate on.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';

function runGit(repoDir: string, ...args: string[]): void {
    execFileSync('git', args, { cwd: repoDir, stdio: 'ignore' });
}

function runBareGit(gitDir: string, ...args: string[]): void {
    execFileSync('git', ['--git-dir', gitDir, ...args], { stdio: 'ignore' });
}

function addLocalOrigin(tmpDir: string, repoDir: string): void {
    const remoteDir = path.join(tmpDir, 'origin.git');
    fs.mkdirSync(remoteDir, { recursive: true });
    runGit(remoteDir, 'init', '--bare');
    const currentBranch = execFileSync('git', ['branch', '--show-current'], {
        cwd: repoDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    runGit(repoDir, 'remote', 'add', 'origin', remoteDir);
    runGit(repoDir, 'push', '-u', 'origin', 'HEAD');
    if (currentBranch) {
        runBareGit(remoteDir, 'symbolic-ref', 'HEAD', `refs/heads/${currentBranch}`);
    }
}

/**
 * Create a minimal repo fixture inside `tmpDir`.
 *
 * Structure created:
 *   test-repo/
 *   ├── .git/                          (bare git init)
 *   ├── src/
 *   │   └── index.ts
 *   ├── docs/
 *   │   └── README.md
 *   └── .vscode/
 *       └── pipelines/
 *           └── p1/
 *               └── pipeline.yaml
 *
 * @returns Absolute path to the created repo directory.
 */
export function createRepoFixture(tmpDir: string): string {
    const repoDir = path.join(tmpDir, 'test-repo');

    // Directories for path browser exploration
    const dirs = [
        path.join(repoDir, 'src'),
        path.join(repoDir, 'docs'),
        path.join(repoDir, '.vscode', 'workflows', 'p1'),
    ];
    for (const dir of dirs) {
        fs.mkdirSync(dir, { recursive: true });
    }

    // Placeholder source files
    fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export default {};\n');
    fs.writeFileSync(path.join(repoDir, 'docs', 'README.md'), '# Docs\n');

    // Pipeline for discovery endpoint
    fs.writeFileSync(
        path.join(repoDir, '.vscode', 'workflows', 'p1', 'pipeline.yaml'),
        [
            'name: "test-pipeline"',
            'description: "Fixture pipeline for E2E tests"',
            'input:',
            '  type: csv',
            '  path: "input.csv"',
            'map:',
            '  prompt: "Analyze {{title}}"',
            '  output:',
            '    - result',
            'reduce:',
            '  type: json',
        ].join('\n') + '\n',
    );

    // Disable local line-ending conversion so fixture commits are stable on Windows hosts.
    runGit(repoDir, 'init');
    runGit(repoDir, 'config', 'user.name', 'test');
    runGit(repoDir, 'config', 'user.email', 'test@test');
    runGit(repoDir, 'config', 'core.autocrlf', 'false');
    runGit(repoDir, 'config', 'core.safecrlf', 'false');
    runGit(repoDir, 'add', '-A');
    runGit(repoDir, 'commit', '-m', 'init', '--allow-empty');
    addLocalOrigin(tmpDir, repoDir);

    return repoDir;
}
