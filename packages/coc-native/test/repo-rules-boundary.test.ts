/**
 * Pull request and repo file rules through the built addon: replays
 * `rust/core/tests/fixtures/repo_rules/golden.json` (what coc's pre-port
 * TypeScript decided) against the wrappers in `src/repo-rules.ts`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    AuthError, explorerChangeFromBatch, isMissingCommitError, prCacheRead, prChecksLifetime, prChecksSnapshot, prDetailLifetime, prListPage,
    prMergeRefusal, prPatchSource, prProviderErrorStatus, prViewerIsAuthor, PullRequestPreconditionError, replaceErrorKind, replaceFilesProblem,
} from '../src/index';

const golden: Record<string, any[]> = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/repo_rules/golden.json'), 'utf8'));

describe('repo rules boundary', () => {
    it('uses cached reads the same way', () => {
        for (const { entry, now, tag, force, state } of golden.cacheReads) {
            expect(prCacheRead(entry, now, { tag, force }), JSON.stringify({ entry, tag, force })).toBe(state);
        }
        for (const { status, lifetime } of golden.details) expect(prDetailLifetime(status)).toEqual(lifetime);
        for (const { status, checks, lifetime } of golden.checks) {
            expect(prChecksLifetime(status, checks.map((check: string | null) => ({ status: check ?? undefined })))).toEqual(lifetime);
        }
    });

    it('pages a list the same way', () => {
        for (const { page, shown } of golden.pages) {
            expect(prListPage(golden.list, page).map(pr => golden.list.indexOf(pr)), JSON.stringify(page)).toEqual(shown);
        }
    });

    it('answers provider failures with the same status', () => {
        for (const { failure, read, write } of golden.errors) {
            let error: unknown = failure.thrown ?? new Error(failure.message);
            if (failure.authCode) error = new AuthError(failure.authCode);
            if (failure.precondition) error = new PullRequestPreconditionError(failure.message);
            for (const key of ['status', 'statusCode', 'cause']) if (key in failure) (error as any)[key] = failure[key];
            expect(prProviderErrorStatus(error, 'read') ?? null, JSON.stringify(failure)).toBe(read);
            expect(prProviderErrorStatus(error, 'write') ?? null, JSON.stringify(failure)).toBe(write);
        }
        for (const { message, missing } of golden.missing) expect(isMissingCommitError(new Error(message))).toBe(missing);
    });

    it('refuses merges for the same reasons', () => {
        for (const { pr, expected, refusal } of golden.merges) expect(prMergeRefusal('7', pr, expected) ?? null).toBe(refusal);
        for (const { viewer, author, isAuthor } of golden.viewers) expect(prViewerIsAuthor(viewer, author) ?? null).toBe(isAuthor);
    });

    it('builds the same checks snapshots and patch sources', () => {
        for (const { first, current, checks, snapshot } of golden.snapshots) expect(prChecksSnapshot(first, current, checks)).toEqual(snapshot);
        for (const { remoteUrl, adoOrgUrl, prId, source, error } of golden.patches) {
            if (error) expect(() => prPatchSource(remoteUrl, prId, adoOrgUrl)).toThrow(error);
            else expect(prPatchSource(remoteUrl, prId, adoOrgUrl)).toEqual(source);
        }
    });

    it('checks text replaces and Explorer changes the same way', () => {
        for (const { query, files, problem } of golden.replaces) expect(replaceFilesProblem(query, files) ?? null).toBe(problem);
        for (const { message, code, kind } of golden.replaceErrors) {
            expect(replaceErrorKind(Object.assign(new Error(message), code ? { code } : {})) ?? null).toBe(kind);
        }
        for (const { paths, rescan, change } of golden.explorer) expect(explorerChangeFromBatch({ paths, rescan })).toEqual(change);
    });
});
