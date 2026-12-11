import { describe, it, expect } from 'vitest';
import {
    diffRepoItems,
    snapshotItem,
    MAX_SNAPSHOT_ITEMS,
    type RepoItem,
} from '../../../src/server/schedule/repo-events/repo-event-diff';

const NOW = Date.parse('2026-12-11T12:00:00Z');
const T0 = '2026-12-11T10:00:00Z';
const T1 = '2026-12-11T11:00:00Z';
const T2 = '2026-12-11T11:30:00Z';

function pr(id: number, over: Partial<RepoItem> = {}): RepoItem {
    return {
        id,
        url: `https://github.com/o/r/pull/${id}`,
        createdAt: T0,
        updatedAt: T0,
        state: 'open',
        author: 'alice',
        title: `PR ${id}`,
        body: 'body',
        labels: [],
        merged: false,
        draft: false,
        base: 'main',
        head: `feature-${id}`,
        headSha: 'sha1',
        ...over,
    };
}

function diff(kind: Parameters<typeof diffRepoItems>[0]['kind'], before: RepoItem[], page: RepoItem[], newSince = T0) {
    const previous = Object.fromEntries(before.map(item => [String(item.id), snapshotItem(item)]));
    return diffRepoItems({ kind, repo: 'o/r', previous, page, newSince, nowMs: NOW });
}

const actions = (result: ReturnType<typeof diff>) => result.events.map(e => `${e.number}:${e.action}${e.label ? `:${e.label}` : ''}`);

describe('diffRepoItems: pull requests', () => {
    it('reports a PR created after newSince as opened, and ignores older unknown PRs', () => {
        const result = diff('pull_request', [], [pr(1, { createdAt: T1, updatedAt: T1 }), pr(2, { createdAt: '2026-12-01T00:00:00Z', updatedAt: T1 })]);
        expect(actions(result)).toEqual(['1:opened']);
        expect(result.events[0]).toMatchObject({ repo: 'o/r', event: 'pull_request', url: 'https://github.com/o/r/pull/1', author: 'alice', base: 'main', occurredAt: T1 });
        expect(Object.keys(result.snapshot).sort()).toEqual(['1', '2']);
    });

    it('dates changes on undated items (Azure DevOps) by when they are first seen', () => {
        const undated = (over: Partial<RepoItem> = {}): RepoItem => ({ ...pr(1), updatedAt: undefined, ...over });
        const first = diffRepoItems({ kind: 'pull_request', repo: 'o/r', previous: {}, page: [undated()], newSince: T0, nowMs: NOW });
        expect(first.events[0]).toMatchObject({ action: 'opened', occurredAt: T0 });
        expect(first.snapshot['1'].updatedAt).toBe(T0);

        const same = diffRepoItems({ kind: 'pull_request', repo: 'o/r', previous: first.snapshot, page: [undated()], newSince: T0, nowMs: NOW + 1000 });
        expect(same.events).toEqual([]);
        expect(same.snapshot['1'].updatedAt).toBe(T0);

        const later = NOW + 60_000;
        const changed = diffRepoItems({ kind: 'pull_request', repo: 'o/r', previous: first.snapshot, page: [undated({ title: 'New' })], newSince: T0, nowMs: later });
        expect(changed.events).toMatchObject([{ action: 'edited', occurredAt: new Date(later).toISOString() }]);
        expect(changed.snapshot['1'].updatedAt).toBe(new Date(later).toISOString());

        // A second edit gets its own dedupe key.
        const again = diffRepoItems({ kind: 'pull_request', repo: 'o/r', previous: changed.snapshot, page: [undated({ title: 'Newer' })], newSince: T0, nowMs: later + 60_000 });
        expect(again.events[0].dedupeKey).not.toBe(changed.events[0].dedupeKey);
    });

    it('reports nothing for an unchanged PR', () => {
        expect(diff('pull_request', [pr(1)], [pr(1)]).events).toEqual([]);
    });

    it('tells merged from closed, and reopened', () => {
        expect(actions(diff('pull_request', [pr(1)], [pr(1, { state: 'closed', merged: true, updatedAt: T1 })]))).toEqual(['1:merged']);
        expect(actions(diff('pull_request', [pr(1)], [pr(1, { state: 'closed', updatedAt: T1 })]))).toEqual(['1:closed']);
        expect(actions(diff('pull_request', [pr(1, { state: 'closed' })], [pr(1, { updatedAt: T1 })]))).toEqual(['1:reopened']);
    });

    it('reports a new head SHA as synchronize, keyed by the SHA', () => {
        const result = diff('pull_request', [pr(1)], [pr(1, { headSha: 'sha2', updatedAt: T1 })]);
        expect(actions(result)).toEqual(['1:synchronize']);
        expect(result.events[0].dedupeKey).toBe('o/r:pull_request:1:synchronize:sha2');
    });

    it('reports draft changes, labels and edits', () => {
        expect(actions(diff('pull_request', [pr(1, { draft: true })], [pr(1, { updatedAt: T1 })]))).toEqual(['1:ready_for_review']);
        expect(actions(diff('pull_request', [pr(1)], [pr(1, { draft: true, updatedAt: T1 })]))).toEqual(['1:converted_to_draft']);
        expect(actions(diff('pull_request', [pr(1, { labels: ['a'] })], [pr(1, { labels: ['b'], updatedAt: T1 })])))
            .toEqual(['1:labeled:b', '1:unlabeled:a']);
        expect(actions(diff('pull_request', [pr(1)], [pr(1, { title: 'New title', updatedAt: T1 })]))).toEqual(['1:edited']);
    });

    it('keeps no free text in the snapshot', () => {
        const snap = diff('pull_request', [], [pr(1, { createdAt: T1, body: 'secret-ish text' })]).snapshot['1'];
        expect(JSON.stringify(snap)).not.toContain('secret-ish');
        expect(snap.contentHash).toMatch(/^[0-9a-f]{40}$/);
    });
});

describe('diffRepoItems: issues', () => {
    const issue = (id: number, over: Partial<RepoItem> = {}): RepoItem => ({
        id, url: `https://github.com/o/r/issues/${id}`, createdAt: T0, updatedAt: T0, state: 'open', title: 'Bug', labels: [], assignees: [], ...over,
    });

    it('reports opened, closed, labeled and assigned', () => {
        expect(actions(diff('issues', [], [issue(5, { createdAt: T1 })]))).toEqual(['5:opened']);
        expect(actions(diff('issues', [issue(5)], [issue(5, { state: 'closed', updatedAt: T1 })]))).toEqual(['5:closed']);
        const result = diff('issues', [issue(5)], [issue(5, { labels: ['bug'], assignees: ['bob'], updatedAt: T1 })]);
        expect(result.events.map(e => [e.action, e.label ?? e.assignee])).toEqual([['labeled', 'bug'], ['assigned', 'bob']]);
    });
});

describe('diffRepoItems: releases', () => {
    const release = (id: number, over: Partial<RepoItem> = {}): RepoItem => ({
        id, url: `https://github.com/o/r/releases/tag/v${id}`, createdAt: T0, updatedAt: T0, state: 'published', draft: false, tag: `v${id}`, title: `v${id}`, ...over,
    });

    it('reports a new published release as created and published', () => {
        expect(actions(diff('release', [], [release(1, { createdAt: T1 })]))).toEqual(['1:created', '1:published']);
        expect(actions(diff('release', [], [release(1, { createdAt: T1, state: 'draft', draft: true })]))).toEqual(['1:created']);
    });

    it('reports a draft becoming published, and edits', () => {
        expect(actions(diff('release', [release(1, { state: 'draft', draft: true })], [release(1, { updatedAt: T1 })]))).toEqual(['1:published']);
        expect(actions(diff('release', [release(1)], [release(1, { title: 'Renamed', updatedAt: T1 })]))).toEqual(['1:edited']);
    });

    it('reports a release gone from the page as deleted only when it is newer than the oldest one shown', () => {
        const old = release(1, { createdAt: '2026-12-01T00:00:00Z' });
        const middle = release(2, { createdAt: T0 });
        const newest = release(3, { createdAt: T1 });
        const result = diff('release', [old, middle, newest], [middle]);
        expect(actions(result)).toEqual(['3:deleted']);
        expect(result.snapshot['3']).toBeUndefined();
        expect(result.snapshot['1']).toBeDefined();
    });
});

describe('diffRepoItems: workflow runs', () => {
    const run = (id: number, over: Partial<RepoItem> = {}): RepoItem => ({
        id, url: `https://github.com/o/r/actions/runs/${id}`, createdAt: T1, updatedAt: T1, state: 'in_progress', workflow: 'CI', branch: 'main', ...over,
    });

    it('reports completed when a run finishes, or appears already finished', () => {
        expect(actions(diff('workflow_run', [run(9)], [run(9, { state: 'completed', conclusion: 'failure', updatedAt: T2 })]))).toEqual(['9:completed']);
        expect(actions(diff('workflow_run', [], [run(9, { state: 'completed', conclusion: 'success' })]))).toEqual(['9:completed']);
        expect(diff('workflow_run', [], [run(9)]).events).toEqual([]);
    });
});

describe('diffRepoItems: snapshot pruning', () => {
    it('drops items not updated for 30 days and keeps at most the newest MAX_SNAPSHOT_ITEMS', () => {
        const stale = pr(1, { updatedAt: '2026-10-01T00:00:00Z' });
        expect(diff('pull_request', [stale], []).snapshot).toEqual({});

        const many = Array.from({ length: MAX_SNAPSHOT_ITEMS + 5 }, (_, i) =>
            pr(i + 1, { updatedAt: new Date(NOW - (i + 1) * 1000).toISOString() }));
        const snapshot = diff('pull_request', many, []).snapshot;
        expect(Object.keys(snapshot)).toHaveLength(MAX_SNAPSHOT_ITEMS);
        expect(snapshot['1']).toBeDefined();
        expect(snapshot[String(MAX_SNAPSHOT_ITEMS + 5)]).toBeUndefined();
    });
});
