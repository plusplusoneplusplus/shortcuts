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
        it('sets the local origin HEAD to the fixture branch', () => {
            createRepoFixture(tmpDir);
            const originGitDir = path.join(tmpDir, 'origin.git');
            const head = execFileSync('git', ['--git-dir', originGitDir, 'symbolic-ref', 'HEAD'], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
            }).trim();

            expect(head).toMatch(/^refs\/heads\/(main|master)$/);
        });
    });
});
