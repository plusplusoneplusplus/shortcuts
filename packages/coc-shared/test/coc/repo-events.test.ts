import { describe, it, expect } from 'vitest';
import {
    describeRepoEventTrigger,
    matchesRepoEventTrigger,
    parseRepoEventTriggers,
    summarizeRepoEvent,
    type RepoEvent,
} from '../../src/coc/repo-events';

const pr: RepoEvent = {
    event: 'pull_request',
    action: 'opened',
    repo: 'octo/app',
    number: 12,
    url: 'https://github.com/octo/app/pull/12',
    occurredAt: '2026-12-11T00:00:00Z',
    dedupeKey: 'k',
    author: 'alice',
    title: 'Fix login redirect',
    body: 'Closes #3',
    base: 'main',
    head: 'fix/login',
    labels: ['bug', 'web'],
    draft: false,
    merged: false,
};

describe('parseRepoEventTriggers', () => {
    it('treats null, undefined and [] as no triggers', () => {
        expect(parseRepoEventTriggers(undefined)).toEqual({ ok: true, value: [] });
        expect(parseRepoEventTriggers(null)).toEqual({ ok: true, value: [] });
        expect(parseRepoEventTriggers([])).toEqual({ ok: true, value: [] });
    });

    it('keeps valid triggers and drops empty actions and filters', () => {
        const result = parseRepoEventTriggers([
            { event: 'pull_request', actions: ['opened', 'opened', 'ready_for_review'], filters: [{ field: 'base', op: 'equals', value: 'main' }] },
            { event: 'release', actions: [], filters: [] },
        ]);
        expect(result).toEqual({
            ok: true,
            value: [
                { event: 'pull_request', actions: ['opened', 'ready_for_review'], filters: [{ field: 'base', op: 'equals', value: 'main' }] },
                { event: 'release' },
            ],
        });
    });

    it.each([
        ['not an array', { event: 'pull_request' }, 'events must be an array'],
        ['unknown event', [{ event: 'push' }], 'events[0].event must be one of'],
        ['action of another kind', [{ event: 'issues', actions: ['merged'] }], 'events[0].actions must be a list of'],
        ['field the kind lacks', [{ event: 'issues', filters: [{ field: 'base', op: 'equals', value: 'main' }] }], 'events[0].filters[0].field'],
        ['unknown operator', [{ event: 'issues', filters: [{ field: 'title', op: 'like', value: 'x' }] }], 'events[0].filters[0].op'],
        ['list operator with a string', [{ event: 'issues', filters: [{ field: 'labels', op: 'one_of', value: 'bug' }] }], 'must be a list of 1 to'],
        ['boolean field with contains', [{ event: 'pull_request', filters: [{ field: 'draft', op: 'contains', value: 'true' }] }], 'draft only supports equals'],
        ['bad regex', [{ event: 'issues', filters: [{ field: 'title', op: 'matches', value: '(' }] }], 'not a valid regular expression'],
    ])('rejects %s', (_name, raw, error) => {
        const result = parseRepoEventTriggers(raw);
        expect(result.ok).toBe(false);
        expect(!result.ok && result.error).toContain(error);
    });

    it('caps the number of triggers', () => {
        const result = parseRepoEventTriggers(Array.from({ length: 11 }, () => ({ event: 'issues' })));
        expect(result.ok).toBe(false);
    });
});

describe('matchesRepoEventTrigger', () => {
    it('matches on kind and action; no actions means any action', () => {
        expect(matchesRepoEventTrigger({ event: 'pull_request' }, pr)).toBe(true);
        expect(matchesRepoEventTrigger({ event: 'pull_request', actions: ['opened'] }, pr)).toBe(true);
        expect(matchesRepoEventTrigger({ event: 'pull_request', actions: ['closed'] }, pr)).toBe(false);
        expect(matchesRepoEventTrigger({ event: 'issues' }, pr)).toBe(false);
    });

    it('requires every filter to hold', () => {
        const match = (filters: any[]) => matchesRepoEventTrigger({ event: 'pull_request', filters }, pr);
        expect(match([{ field: 'base', op: 'equals', value: 'main' }, { field: 'author', op: 'one_of', value: ['alice', 'bob'] }])).toBe(true);
        expect(match([{ field: 'base', op: 'equals', value: 'main' }, { field: 'author', op: 'equals', value: 'bob' }])).toBe(false);
        expect(match([{ field: 'title', op: 'contains', value: 'login' }])).toBe(true);
        expect(match([{ field: 'head', op: 'starts_with', value: 'fix/' }])).toBe(true);
        expect(match([{ field: 'title', op: 'matches', value: 'Fix .*' }])).toBe(true);
        expect(match([{ field: 'title', op: 'matches', value: 'Fix' }])).toBe(false); // full match
        expect(match([{ field: 'draft', op: 'equals', value: 'false' }])).toBe(true);
        expect(match([{ field: 'merged', op: 'equals', value: 'true' }])).toBe(false);
    });

    it('treats labels as a set', () => {
        const match = (filter: any) => matchesRepoEventTrigger({ event: 'pull_request', filters: [filter] }, pr);
        expect(match({ field: 'labels', op: 'equals', value: 'bug' })).toBe(true);
        expect(match({ field: 'labels', op: 'one_of', value: ['docs', 'web'] })).toBe(true);
        expect(match({ field: 'labels', op: 'not_one_of', value: ['skip-review'] })).toBe(true);
        expect(match({ field: 'labels', op: 'not_one_of', value: ['web'] })).toBe(false);
        expect(matchesRepoEventTrigger(
            { event: 'pull_request', filters: [{ field: 'labels', op: 'not_one_of', value: ['web'] }] },
            { ...pr, labels: [] },
        )).toBe(true);
    });

    it('fails a filter on a field the event lacks', () => {
        expect(matchesRepoEventTrigger(
            { event: 'pull_request', filters: [{ field: 'base', op: 'equals', value: 'main' }] },
            { ...pr, base: undefined },
        )).toBe(false);
    });
});

describe('describe and summarize', () => {
    it('describes a trigger as a chip label', () => {
        expect(describeRepoEventTrigger({ event: 'pull_request', actions: ['opened', 'ready_for_review'], filters: [{ field: 'base', op: 'equals', value: 'main' }] }))
            .toBe('PR opened, ready_for_review · base main');
        expect(describeRepoEventTrigger({ event: 'issues', filters: [{ field: 'labels', op: 'not_one_of', value: ['a', 'b'] }] }))
            .toBe('Issue any change · labels not one of a|b');
    });

    it('summarizes events for run history', () => {
        expect(summarizeRepoEvent(pr)).toBe('PR #12 opened by alice: Fix login redirect');
        expect(summarizeRepoEvent({ ...pr, event: 'issues', action: 'labeled', label: 'bug' })).toBe('Issue #12 labeled (bug) by alice: Fix login redirect');
        expect(summarizeRepoEvent({ ...pr, event: 'workflow_run', action: 'completed', workflow: 'CI', conclusion: 'failure' }))
            .toBe('CI run failure by alice');
        expect(summarizeRepoEvent({ ...pr, event: 'release', action: 'published', tag: 'v1.2.0', title: 'v1.2.0' }))
            .toBe('Release v1.2.0 published by alice: v1.2.0');
    });
});
