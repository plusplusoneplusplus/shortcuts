/**
 * N-API boundary tests for coc's repos state (`src/repos.ts`).
 *
 * `rust/core/tests/repos.rs` pins the Rust core against the TypeScript stores
 * it replaced. This replays the same golden through the wrapper: request
 * bodies crossing as JSON, the three storage-scope shapes, stored rows coming
 * back verbatim, the clock read from `Date.now()`, and `toISOString`'s
 * `RangeError`. The git summary is checked against real repositories.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    clearRepoGitInfoCache,
    emptyReviewProgress,
    MAX_FILE_PATH_LENGTH,
    MAX_FILES_PER_SET,
    MAX_RECENT_OPENED_PULL_REQUESTS,
    MAX_RECENT_PR_TITLE_LENGTH,
    MAX_RECENT_PR_WEB_URL_LENGTH,
    RecentOpenedPullRequestStore,
    REPO_GIT_INFO_TTL_MS,
    repoInfoFromWorkspace,
    ReviewProgressStore,
    validateRecentOpenedPullRequestInput,
    validateReviewProgressInput,
} from '../src/repos';
import { NativeDatabase } from '../src/sqlite';

const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'repos', 'golden.json'), 'utf8'),
);

const json = (value: unknown): unknown => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

afterEach(() => {
    vi.useRealTimers();
});

describe('repos review state golden', () => {
    it('limits and the empty record match', () => {
        expect({
            MAX_FILES_PER_SET, MAX_FILE_PATH_LENGTH, MAX_RECENT_OPENED_PULL_REQUESTS,
            MAX_RECENT_PR_TITLE_LENGTH, MAX_RECENT_PR_WEB_URL_LENGTH,
        }).toEqual(golden.limits);
        expect(emptyReviewProgress('repo', '1', 'sha')).toEqual(golden.empty);
    });

    it('validation matches', () => {
        for (const { input, output } of golden.validation.review) {
            expect(json(validateReviewProgressInput(input))).toEqual(output);
        }
        for (const { input, output } of golden.validation.recent) {
            expect(json(validateRecentOpenedPullRequestInput(input))).toEqual(output);
        }
    });

    it('an accepted entry without a URL still carries the webUrl key', () => {
        const result = validateRecentOpenedPullRequestInput({ number: 1, title: 't' });
        expect(result.ok && 'webUrl' in result.entry).toBe(true);
        expect(validateReviewProgressInput(undefined)).toEqual({ ok: false, error: 'body must be a JSON object' });
    });

    for (const scenario of golden.scenarios) {
        it(`store scenario: ${scenario.name}`, () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            const db = new NativeDatabase(':memory:');
            try {
                const reviews = new ReviewProgressStore(db);
                const recents = new RecentOpenedPullRequestStore(db);
                for (const op of scenario.ops) {
                    if (op.now !== undefined) vi.setSystemTime(op.now);
                    const run = (): unknown => {
                        switch (op.op) {
                            case 'read': return reviews.read(op.ws, op.repo, op.pr, op.head, op.scope);
                            case 'write': return reviews.write(op.ws, op.repo, op.pr, op.record, op.updatedAt ? { updatedAt: op.updatedAt } : undefined, op.scope);
                            case 'list': return recents.list(op.ws, op.repo, op.scope);
                            case 'record': return recents.record(op.ws, op.repo, op.entry, op.openedAt ? { openedAt: op.openedAt } : undefined, op.scope);
                            case 'remove': return recents.remove(op.ws, op.repo, op.number, op.scope);
                            case 'raw':
                                db.prepare('INSERT OR REPLACE INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, ?)')
                                    .run(op.collection, op.ws, op.id, op.json, 0);
                                return null;
                            default: throw new Error(`unknown op ${op.op}`);
                        }
                    };
                    if (op.error !== undefined) {
                        expect(run).toThrow(RangeError);
                        expect(run).toThrow(op.error);
                    } else {
                        expect(json(run())).toEqual(op.result);
                    }
                }
                const rows = db.prepare('SELECT collection, workspace_id AS workspaceId, id, json, updated_at AS updatedAt FROM documents ORDER BY collection, workspace_id, id').all();
                expect(rows).toEqual(scenario.rows);
            } finally {
                db.close();
            }
        });
    }
});

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

describe('repoInfoFromWorkspace', () => {
    let root: string | undefined;
    afterEach(() => {
        clearRepoGitInfoCache();
        if (root) rmSync(root, { recursive: true, force: true });
        root = undefined;
    });

    function tempRepo(): string {
        root = realpathSync.native(mkdtempSync(join(tmpdir(), 'coc-repos-')));
        const repo = join(root, 'repo');
        execFileSync('git', ['init', '-q', repo]);
        git(repo, 'config', 'core.autocrlf', 'false');
        git(repo, 'config', 'user.email', 'test@example.com');
        git(repo, 'config', 'user.name', 'Test');
        return repo;
    }

    it('reads head and origin, lets a stored remote win, and omits a missing one', async () => {
        const repo = tempRepo();
        const empty = await repoInfoFromWorkspace({ id: 'r', name: 'n', rootPath: repo });
        expect(empty).toMatchObject({ id: 'r', name: 'n', localPath: repo, headSha: '' });
        expect(empty).not.toHaveProperty('remoteUrl');
        expect(Number.isNaN(Date.parse(empty.clonedAt))).toBe(false);

        clearRepoGitInfoCache();
        git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
        git(repo, 'remote', 'add', 'origin', 'https://example.com/a.git');
        const info = await repoInfoFromWorkspace({ id: 'r', name: 'n', rootPath: repo, remoteUrl: null });
        expect(info.headSha).toBe(git(repo, 'rev-parse', '--short', 'HEAD'));
        expect(info.remoteUrl).toBe('https://example.com/a.git');
        const stored = await repoInfoFromWorkspace({ id: 'r', name: 'n', rootPath: repo, remoteUrl: 'https://example.com/ws.git' });
        expect(stored.remoteUrl).toBe('https://example.com/ws.git');
    }, 30_000);

    it('shares reads per root until the TTL passes', async () => {
        const repo = tempRepo();
        git(repo, 'remote', 'add', 'origin', 'https://example.com/a.git');
        const now = Date.now();
        const spy = vi.spyOn(Date, 'now').mockReturnValue(now);
        try {
            const ws = { id: 'r', name: 'r', rootPath: repo };
            const [a, b] = await Promise.all([repoInfoFromWorkspace(ws), repoInfoFromWorkspace(ws)]);
            expect([a.remoteUrl, b.remoteUrl]).toEqual(['https://example.com/a.git', 'https://example.com/a.git']);
            git(repo, 'remote', 'set-url', 'origin', 'https://example.com/b.git');
            spy.mockReturnValue(now + REPO_GIT_INFO_TTL_MS - 1);
            expect((await repoInfoFromWorkspace(ws)).remoteUrl).toBe('https://example.com/a.git');
            spy.mockReturnValue(now + REPO_GIT_INFO_TTL_MS + 1);
            expect((await repoInfoFromWorkspace(ws)).remoteUrl).toBe('https://example.com/b.git');
        } finally {
            spy.mockRestore();
        }
    }, 30_000);

    it('answers empty git fields for a missing folder', async () => {
        root = realpathSync.native(mkdtempSync(join(tmpdir(), 'coc-repos-')));
        const info = await repoInfoFromWorkspace({ id: 'x', name: 'x', rootPath: join(root, 'missing') });
        expect(info.headSha).toBe('');
        expect(info).not.toHaveProperty('remoteUrl');
    }, 30_000);
});
