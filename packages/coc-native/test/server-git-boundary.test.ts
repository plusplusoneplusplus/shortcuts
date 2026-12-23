/**
 * N-API boundary tests for coc's `server/git` helpers (`src/server-git.ts`).
 *
 * `rust/core/tests/server_git.rs` replays the golden against the Rust core
 * with the error probes it recorded; this replays it through the wrapper,
 * rebuilding each error object from its recipe, so the probes the wrapper
 * builds, the JSON crossing and the file paths are checked as callers see
 * them. Values are compared as `JSON.stringify` text, so key order counts.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    adoMergeability,
    adoVote,
    AUTO_PULL_STATE_FILE_NAME,
    buildPatchTransferMetadata,
    buildRebaseReorderPrompt,
    computeFirstTickDelayMs,
    createPullRequestErrorInfo,
    detectPullRequestProviderResult,
    encodePrQueryCursor,
    latestGitHubVotes,
    mapAdoPullRequests,
    mapGitHubSearchNodes,
    parsePrQueryArgs,
    prErrorInfo,
    prQueryErrorFor,
    pullRequestBranchBaseName,
    pullRequestNotAuthorizedMessage,
    readAutoPullState,
    summarizeChecks,
    toGitOpCommitMetadata,
    writeAutoPullState,
} from '../src/server-git';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'server_git', 'golden.json'), 'utf8'),
);

const text = (value: unknown) => value === undefined ? 'undefined' : JSON.stringify(value);
const undef = (value: any) => value && typeof value === 'object' && value.undefined === true ? undefined : value;

function run(fn: () => unknown): string {
    try {
        return text(fn());
    } catch (err: any) {
        return JSON.stringify({ error: { code: err.code ?? err.name, message: err.message } });
    }
}

const nonJsonErrors: Record<string, () => unknown> = {
    'nan-status': () => Object.assign(new Error('x'), { status: NaN }),
    'inf-status': () => Object.assign(new Error('x'), { status: Infinity }),
    'nan-status-code': () => Object.assign(new Error('x'), { status: undefined, statusCode: NaN }),
    'headers-get-zero': () => Object.assign(new Error('Forbidden'), { status: 403, headers: new Headers({ 'x-ratelimit-remaining': '0' }) }),
    'headers-get-retry': () => Object.assign(new Error('Forbidden'), { status: 403, response: { headers: new Headers({ 'retry-after': '1' }) } }),
    'headers-get-none': () => Object.assign(new Error('Forbidden'), { status: 403, headers: new Headers({}) }),
};

function buildError(testCase: any): unknown {
    const recipe = testCase.recipe;
    if (!recipe) return nonJsonErrors[testCase.label]();
    if (recipe.undefinedValue) return undefined;
    if ('value' in recipe) return recipe.value;
    const base: any = recipe.error !== undefined ? new Error(recipe.error) : {};
    if (recipe.name) base.name = recipe.name;
    return Object.assign(base, recipe.props ?? {});
}

function resultText(result: { value?: unknown; error?: unknown }): string {
    return result.error ? JSON.stringify({ error: result.error }) : text(result.value);
}

describe('pull request queries', () => {
    it('parses tool arguments and cursors', () => {
        for (const c of golden.parsePrQueryRequest) {
            expect(resultText(parsePrQueryArgs(c.args)), JSON.stringify(c.args)).toBe(c.expected);
        }
        // `undefined` arguments are refused like a non-object.
        expect(parsePrQueryArgs(undefined).error?.code).toBe('invalid-input');
    });

    it('encodes cursors', () => {
        for (const c of golden.encodePrQueryCursor) {
            expect(encodePrQueryCursor(c.identity, c.filters, c.position)).toBe(c.expected);
        }
    });

    it('maps provider errors', () => {
        for (const c of golden.prQueryErrors) {
            const err = buildError(c);
            const info = prErrorInfo(err);
            expect(String(info.status), c.label).toBe(c.status);
            expect(info.rateLimited, c.label).toBe(c.rateLimited);
            for (const provider of ['github', 'ado'] as const) {
                for (const context of ['repository', 'request'] as const) {
                    expect(JSON.stringify(prQueryErrorFor(err, provider, context)), `${c.label} ${provider} ${context}`)
                        .toBe(c[provider][context]);
                }
            }
            expect(JSON.stringify(prQueryErrorFor(err, 'github', 'search')), c.label).toBe(c.githubSearch);
        }
    });

    it('summarizes checks and maps provider results', () => {
        for (const c of golden.summarizeChecks) expect(text(summarizeChecks(c.statuses))).toBe(c.expected);
        for (const c of golden.githubSearchNodes) expect(run(() => mapGitHubSearchNodes(c.nodes))).toBe(c.expected);
        for (const c of golden.latestGitHubVotes) expect(run(() => latestGitHubVotes(c.reviewers))).toBe(c.expected);
        for (const c of golden.adoCandidates) {
            const actual = run(() => mapAdoPullRequests([c.pr], 'https://dev.azure.com/o/p%20x/_git/r')[0]);
            expect(actual).toBe(c.expected);
        }
        for (const c of golden.adoMergeability) expect(text(adoMergeability(undef(c.status)))).toBe(c.expected);
        for (const c of golden.adoVotes) expect(text(adoVote(undef(c.vote)))).toBe(c.expected);
    });
});

describe('pull request creation', () => {
    it('detects the provider from the remote URL', () => {
        for (const c of golden.detectPullRequestProvider) {
            const result = detectPullRequestProviderResult(c.url);
            const actual = result.error ? JSON.stringify({ error: result.error }) : JSON.stringify(result.value);
            expect(actual, c.url).toBe(c.expected);
        }
    });

    it('classifies failures', () => {
        for (const c of golden.createErrors) {
            const err = buildError(c);
            const one = createPullRequestErrorInfo(err, 1);
            expect(one.isAuthRefusal, c.label).toBe(c.isAuthRefusal);
            expect(one.errorText, c.label).toBe(c.errorText);
            expect(one.transientAutoMergeFailure, c.label).toBe(c.transient);
            expect(JSON.stringify(one.autoMergeFailure), c.label).toBe(c.autoMergeFailure1);
            expect(JSON.stringify(createPullRequestErrorInfo(err, 3).autoMergeFailure), c.label).toBe(c.autoMergeFailure3);
        }
    });

    it('writes messages and branch names', () => {
        for (const c of golden.notAuthorizedMessage) expect(pullRequestNotAuthorizedMessage(c.provider, c.detail)).toBe(c.expected);
        for (const c of golden.branchBaseName) expect(pullRequestBranchBaseName(c.sha, c.subject)).toBe(c.expected);
    });
});

describe('patch transfer metadata', () => {
    it('builds sanitized provenance', () => {
        for (const c of golden.buildPatchTransferMetadata) {
            const actual = buildPatchTransferMetadata(c.body, c.targetWorkspace, c.targetBranch, c.targetHead ?? undefined, c.stashed);
            expect(text(actual), JSON.stringify(c)).toBe(c.expected);
        }
        for (const c of golden.toGitOpCommitMetadata) expect(text(toGitOpCommitMetadata(c.payload))).toBe(c.expected);
    });
});

describe('rebase reorder prompt', () => {
    it('renders both platforms', () => {
        for (const c of golden.rebasePrompt) {
            expect(buildRebaseReorderPrompt(c.repoRoot, c.commits, c.windows ? 'win32' : 'linux')).toBe(c.expected);
        }
    });
});

describe('auto-pull state', () => {
    function withDataDir(fn: (dataDir: string, file: string) => void): void {
        const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'server-git-boundary-')));
        try {
            fn(dataDir, path.join(dataDir, 'repos', 'ws', AUTO_PULL_STATE_FILE_NAME));
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    }

    it('reads state files', () => {
        for (const c of golden.autoPullRead) {
            withDataDir((dataDir, file) => {
                if (c.fileText !== null) {
                    fs.mkdirSync(path.dirname(file), { recursive: true });
                    fs.writeFileSync(file, c.fileText, 'utf-8');
                }
                expect(text(readAutoPullState(dataDir, 'ws')), JSON.stringify(c.fileText)).toBe(c.expected);
            });
        }
    });

    it('writes state files atomically', () => {
        for (const c of golden.autoPullWrite) {
            withDataDir((dataDir, file) => {
                writeAutoPullState(dataDir, 'ws', c.state);
                expect(fs.readFileSync(file, 'utf-8')).toBe(c.fileText);
                expect(fs.readdirSync(path.dirname(file))).toEqual(c.files);
            });
        }
    });

    it('never throws when the state cannot be written', () => {
        withDataDir((dataDir) => {
            fs.writeFileSync(path.join(dataDir, 'repos'), 'not a directory');
            expect(() => writeAutoPullState(dataDir, 'ws', { lastRunAt: '2026-01-01T00:00:00.000Z', outcome: 'success' })).not.toThrow();
        });
    });

    it('computes the first tick delay', () => {
        for (const c of golden.autoPullFirstTickDelay) {
            const actual = computeFirstTickDelayMs({
                state: c.state ?? undefined,
                intervalMinutes: c.intervalMinutes,
                now: c.now,
                staggerIndex: c.staggerIndex ?? undefined,
            });
            expect(actual, JSON.stringify(c)).toBe(c.expected);
        }
    });
});

describe('ill-formed input', () => {
    it('crosses lone surrogates as U+FFFD instead of failing', () => {
        const metadata = buildPatchTransferMetadata<{ sourceServer?: { id: string } }>(
            { sourceServer: { id: 'srv\ud83d' } }, { id: 'ws' }, 'main', undefined, false,
        );
        expect(metadata.sourceServer?.id).toBe('srv\ufffd');
    });
});
