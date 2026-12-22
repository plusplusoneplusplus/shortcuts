/**
 * Verifies that createRepoFixture() produces the
 * expected on-disk structures for E2E tests.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { createRepoFixture } from '../e2e/fixtures/repo-fixtures';

describe('repo-fixtures', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-fix-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    describe('createRepoFixture', () => {
        it('returns path to test-repo directory', () => {
            const repoDir = createRepoFixture(tmpDir);
            expect(repoDir).toBe(path.join(tmpDir, 'test-repo'));
            expect(fs.existsSync(repoDir)).toBe(true);
        });

        it('creates subdirs for path browser (src, docs)', () => {
            const repoDir = createRepoFixture(tmpDir);
            expect(fs.statSync(path.join(repoDir, 'src')).isDirectory()).toBe(true);
            expect(fs.statSync(path.join(repoDir, 'docs')).isDirectory()).toBe(true);
        });

        it('initialises a git repository', () => {
            const repoDir = createRepoFixture(tmpDir);
            expect(fs.existsSync(path.join(repoDir, '.git'))).toBe(true);
        });

        it('sets the local origin HEAD to the fixture branch', () => {
            createRepoFixture(tmpDir);
            const originGitDir = path.join(tmpDir, 'origin.git');
            const head = execFileSync('git', ['--git-dir', originGitDir, 'symbolic-ref', 'HEAD'], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
            }).trim();

            expect(head).toMatch(/^refs\/heads\/(main|master)$/);
        });

        it('creates pipeline.yaml for pipeline discovery', () => {
            const repoDir = createRepoFixture(tmpDir);
            const yamlPath = path.join(repoDir, '.vscode', 'workflows', 'p1', 'pipeline.yaml');
            expect(fs.existsSync(yamlPath)).toBe(true);

            const content = fs.readFileSync(yamlPath, 'utf-8');
            expect(content).toContain('name: "test-pipeline"');
            expect(content).toContain('input:');
        });

        it('creates placeholder source files', () => {
            const repoDir = createRepoFixture(tmpDir);
            expect(fs.existsSync(path.join(repoDir, 'src', 'index.ts'))).toBe(true);
            expect(fs.existsSync(path.join(repoDir, 'docs', 'README.md'))).toBe(true);
        });
    });
});
