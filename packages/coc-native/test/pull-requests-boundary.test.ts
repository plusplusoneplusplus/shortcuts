import { describe, expect, it } from 'vitest';
import * as browser from '@plusplusoneplusplus/coc-shared/git/pull-request-detection';
import { parsePullRequestUrl as browserParse } from '@plusplusoneplusplus/coc-shared/coc';
import * as native from '../src/pull-requests';
import { comparePullRequestsByCreatedDesc as browserCompare, sortPullRequestsByCreatedDesc as browserSort } from 'browser-pull-request-sort';

const github = 'https://github.com/org/repo/pull/42';
const urls = [
    github, 'https://www.github.com/Owner/repo/pull/0042/files?x=1#y',
    'https://dev.azure.com/org/My%20Project/_git/repo/pullrequest/9?_a=files',
    'https://Contoso.visualstudio.com/DefaultCollection/proj/_git/repo/pullrequest/3',
    'https://github.com/org/repo/pull/0', 'https://github.com/org/repo/pull/12abc',
    'https://github.com/org/repo/pull/9007199254740992',
    'https://github.com/org/repo/pull/9007199254740991',
    'https://account:secret@github.com/org/repo/pull/1',
    'https://github.com:443/org/repo/pull/1', 'https://github.com:8443/org/repo/pull/1',
    'http://github.com/org/repo/pull/1', 'https://host/org/repo/pull/1', 'not a URL',
    'https://github.com/%ZZ/repo/pull/1', 'https://github.com/org%2Fother/repo/pull/1',
    'https://github.com/org%5Cother/repo/pull/1', 'https://github.com/org/repo/pull/1%00',
    'https://github.com/org/repo/issues/1', 'https://dev.azure.com/org/proj/_git/repo',
    "https://dev.azure.com/org/pr%C3%B6j/_git/a!b'c/pullrequest/1",
];
const created = { success: true, url: github, id: 42, provider: 'github' };

describe('Rust PR helpers match dashboard logic', () => {
    it('orders all remaining git-area PR helpers with stable ties and original records', () => {
        const prs = [
            { createdAt: new Date('2026-01-02'), number: 2 },
            { createdAt: '2026-01-02T00:00:00Z', number: 3 },
            { createdAt: 'invalid', id: '4' },
            { createdAt: null, number: 1 },
            { number: Number.NaN, id: 99 },
            { createdAt: new Date(Number.NaN), id: 'not a number' },
            { createdAt: '2026-01-01T00:00:00Z', id: '5' },
            { createdAt: '2026-01-02T00:00:00Z', number: 3, title: 'stable tie' },
            { createdAt: '', id: Number.POSITIVE_INFINITY },
        ];
        const actual = native.sortPullRequestsByCreatedDesc(prs);
        expect(actual).toStrictEqual(browserSort(prs));
        expect(prs.map(pr => actual.includes(pr))).toEqual(prs.map(() => true));
        for (const a of prs) {
            for (const b of prs) expect(native.comparePullRequestsByCreatedDesc(a, b)).toBe(browserCompare(a, b));
        }
        expect(native.sortPullRequestsByCreatedDesc([])).toEqual([]);
    });
    it('parses URLs without changing canonical identity or invalid-input rules', () => {
        for (const input of urls) {
            expect(native.parsePullRequestUrl(input), input).toStrictEqual(browserParse(input));
        }
    });

    it('requires positive creation evidence, handles envelopes, and scopes to the repository', () => {
        const results: unknown[] = [
            created, JSON.stringify(created), { content: [{ type: 'text', text: JSON.stringify(created) }] },
            { structuredContent: created }, { success: false, url: github },             { ...created, isError: true },
            { ...created, id: 43 }, { ...created, number: '42' }, { ...created, provider: 'ado' },
            { ...created, provider: undefined }, { ...created, provider: null },
            { ...created, number: undefined }, { ...created, success: undefined },
            { ...created, url: github + '/files' }, { ...created, error: '' },
            { ...created, autoMerge: { requested: true, enabled: false, warning: '  Refused  ', reason: 'clean' } },
            { ...created, autoMerge: { requested: true, enabled: true } },
            { content: [{ type: 'text', text: JSON.stringify({ ...created, url: urls[2], provider: 'ado', id: 9 }) }] },
            { content: [{ type: 'text', text: JSON.stringify(created) }, { type: 'text', text: '{"success":false}' }] },
            { ...created, url: 'https://api.github.com/repos/org/repo/pulls/42', html_url: github, number: 42, id: 999 },
            ...urls.map(url => ({ ...created, url })), null, '', 'Created ' + github,
        ];
        const names = ['create_pull_request', 'mcp__coc__create_pull_request', 'MCP__GITHUB__CREATE_PULL_REQUEST', 'recreate_pull_request', 'bash'];
        const statuses = [undefined, 'completed', 'FAILED', 'pending', 'running', 'cancelled'];
        for (const result of results) {
            for (const name of names) {
                for (const status of statuses) {
                    const calls = [{ id: 't', name, result, status }];
                    for (const remoteUrl of [undefined, null, 'git@github.com:org/repo.git', 'https://github.com/other/repo', 'https://dev.azure.com/org']) {
                        expect(native.detectPullRequestsInToolGroup(calls, { remoteUrl }), JSON.stringify({ result, name, status, remoteUrl }))
                            .toStrictEqual(browser.detectPullRequestsInToolGroup(calls, { remoteUrl }));
                    }
                }
            }
        }
    });

    it('recognizes shell creation but ignores quoted text, reads and already-existing PRs', () => {
        const commands = [
            'gh pr create --fill', 'echo "gh pr create"; gh pr create --fill',
            'echo "gh pr create"', 'rg "gh pr create" .', 'python publish.py',
            "bash -lc 'gh pr create --fill'", 'sh -c "az repos pr create --title \\"feat\\""',
            "bash -lc 'echo gh pr create'", 'if true; then gh pr create; fi',
            'git push && gh pr create', 'gh pr view 1; gh pr create',
        ];
        const results = [github, `${urls[2]}\n${github}`, `${github}\n${urls[2]}`, 'already exists:\n' + github];
        for (const command of commands) {
            for (const result of results) {
                const calls = [{ id: 'shell', name: 'bash', args: { command }, result }];
                expect(native.detectPullRequestsInToolGroup(calls), command)
                    .toStrictEqual(browser.detectPullRequestsInToolGroup(calls));
            }
        }
    });

    it('keeps the latest auto-merge notice and first tool identity for duplicate URLs', () => {
        const calls = [
            { id: 'first', name: 'create_pull_request', result: { ...created, autoMerge: { requested: true, enabled: false } } },
            { id: 'second', name: 'create_pull_request', result: { ...created, autoMerge: { requested: true, enabled: true } } },
        ];
        expect(native.detectPullRequestsInToolGroup(calls)).toStrictEqual(browser.detectPullRequestsInToolGroup(calls));
        for (const pr of browser.detectPullRequestsInToolGroup(calls)) {
            expect(native.syntheticRemoteUrlForDetectedPr(pr)).toBe(browser.syntheticRemoteUrlForDetectedPr(pr));
        }
    });

    it('merges turn records with original host fields and references intact', () => {
        const result = { ...created };
        const date = new Date(0);
        const first = { id: 't', name: 'bash', args: { command: 'gh pr create' }, result, date, extra: 1n };
        const variants = [
            { id: 't', status: 'running' }, { id: 't', result: '', name: '' },
            { id: 't', result: false, args: {} }, { id: 't', args: { command: '' }, result: github, status: 'completed' },
            { id: 't', args: undefined, status: undefined, name: undefined },
            { id: 't', toolName: 'bash', args: 'gh pr create', extra: result },
        ];
        for (const next of variants) {
            const turns = [{ timeline: [{ toolCall: first }, {}], toolCalls: [next, { id: '', name: 'bash' }] }, { toolCalls: [first] }];
            const actual = native.collectToolCallsFromTurns(turns);
            expect(actual).toStrictEqual(browser.collectToolCallsFromTurns(turns));
            expect(actual[0].date).toBe(date);
            expect(actual[1]).toBe(first);
        }
        expect(native.collectToolCallsFromTurns(undefined)).toEqual([]);
    });

    it('bounds cyclic envelopes without rejecting unrelated cyclic host fields', () => {
        const cycle: Record<string, unknown> = { success: true, url: github, id: 42 };
        cycle.structuredContent = cycle;
        const calls = [{ id: 'cycle', name: 'create_pull_request', result: cycle }];
        expect(native.detectPullRequestsInToolGroup(calls)).toStrictEqual(browser.detectPullRequestsInToolGroup(calls));
        const unrelated: Record<string, unknown> = { ...created };
        unrelated.extra = unrelated;
        const ignored = [{ id: 'ignored', name: 'create_pull_request', result: unrelated }];
        expect(native.detectPullRequestsInToolGroup(ignored)).toStrictEqual(browser.detectPullRequestsInToolGroup(ignored));
    });
});
