/**
 * What a finished iteration leaves in the session's files that depends on the
 * real disk and Git: the journal's age and the checked out commit. The rest is
 * pinned by coc-native's `ralph_run` golden.
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import { orchestrateRalphIteration } from '../../../src/server/ralph/orchestrate';

let dataDir: string;
let store: RalphSessionStore;
const WS = 'ws-1';
const SID = 'sess-rec';

beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'record-iteration-test-'));
    store = new RalphSessionStore({ dataDir });
    await store.initSession(WS, SID, { originalGoal: 'g', maxIterations: 3 });
});
afterEach(() => {
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

/** Finish iteration 1 and return its saved record. */
async function finishIteration(input: { workingDirectory?: string; iterationStartMs?: number }) {
    await orchestrateRalphIteration({
        responseText: 'RALPH_PROGRESS:\nsafety-net body\nRALPH_NEXT',
        completedTaskId: 't', processId: 'p', workspaceId: WS, sessionId: SID,
        originalGoal: 'g', currentIteration: 1, maxIterations: 3, iterationStartMs: input.iterationStartMs,
        deps: {
            dataDir,
            workingDirectory: input.workingDirectory,
            enqueueTask: () => 'next',
            broadcastSessionComplete: () => {},
        },
    });
    return (await store.readSessionRecord(WS, SID))!.iterations[0];
}

describe('the journal section', () => {
    it('is not added when the agent wrote the journal during the iteration', async () => {
        const journal = store.getProgressPath(WS, SID);
        fs.writeFileSync(journal, '# header\n\n## Iteration 1 — RALPH_NEXT — t\nai-wrote\n', 'utf-8');

        const record = await finishIteration({ iterationStartMs: Date.now() - 60_000 });

        expect(fs.readFileSync(journal, 'utf-8')).toContain('ai-wrote');
        expect(fs.readFileSync(journal, 'utf-8')).not.toContain('safety-net body');
        expect(record.exitSignal).toBe('RALPH_NEXT');
    });

    it('is added when the journal did not change since the iteration started', async () => {
        await finishIteration({ iterationStartMs: Date.now() + 60_000 });
        expect(await store.readProgress(WS, SID)).toContain('safety-net body');
    });
});

// ============================================================================
// headSha capture — closes the PR-submit commit range at this iteration.
// ============================================================================

function git(dir: string, ...args: string[]): string {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf-8' }).replace(/\r?\n$/, '');
}

function makeRepo(prefix: string, message: string): { dir: string; sha: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@test.com');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(dir, 'a.txt'), `${message}\n`, 'utf-8');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', message);
    return { dir, sha: git(dir, 'rev-parse', 'HEAD') };
}

describe('the iteration record\'s HEAD', () => {
    let workspaceRepo: { dir: string; sha: string };
    let worktreeRepo: { dir: string; sha: string };
    let nonGitDir: string;

    beforeAll(() => {
        workspaceRepo = makeRepo('record-iteration-ws-', 'workspace');
        worktreeRepo = makeRepo('record-iteration-wt-', 'worktree');
        nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'record-iteration-nongit-'));
    });

    afterAll(() => {
        for (const dir of [workspaceRepo.dir, worktreeRepo.dir, nonGitDir]) {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
    });

    it('is the checked out commit', async () => {
        expect((await finishIteration({ workingDirectory: workspaceRepo.dir })).headSha).toBe(workspaceRepo.sha);
    });

    it('is absent when git cannot be read', async () => {
        expect((await finishIteration({ workingDirectory: nonGitDir })).headSha).toBeUndefined();
    });

    it('is absent when no directory is known', async () => {
        expect((await finishIteration({})).headSha).toBeUndefined();
    });

    it('comes from the worktree, not the workspace root, for a worktree session', async () => {
        await store.updateSessionRecord(WS, SID, record => ({
            ...record!,
            worktree: {
                id: SID,
                workspaceId: WS,
                path: worktreeRepo.dir,
                branch: 'coc/x',
                baseSha: worktreeRepo.sha,
                createdAt: '2026-05-11T08:00:00.000Z',
                sourceDirty: false,
            },
        }));
        expect((await finishIteration({ workingDirectory: workspaceRepo.dir })).headSha).toBe(worktreeRepo.sha);
    });
});
