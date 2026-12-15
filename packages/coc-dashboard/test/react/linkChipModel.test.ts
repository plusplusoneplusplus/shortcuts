import { describe, expect, it } from 'vitest';
import {
    chatChipInfo,
    isBareLink,
    parseChatLinkHref,
    parsePrLinkHref,
    prChipState,
    prRepoLabel,
    prShortLabel,
    remoteMatchesPr,
} from '../../src/react/shared/link-chips/linkChipModel';

describe('parseChatLinkHref', () => {
    it('reads #repos/{selection}/chats/{id} links', () => {
        expect(parseChatLinkHref('#repos/ws-1/chats/task-9')).toEqual({ kind: 'chat', selectionId: 'ws-1', processId: 'task-9' });
        expect(parseChatLinkHref('#repos/remote%3Aa%3Ab/chats/p%201')).toEqual({ kind: 'chat', selectionId: 'remote:a:b', processId: 'p 1' });
    });

    it('reads legacy process and session links', () => {
        expect(parseChatLinkHref('#/process/abc')).toEqual({ kind: 'chat', processId: 'abc' });
        expect(parseChatLinkHref('#/processes/abc')).toEqual({ kind: 'chat', processId: 'abc' });
        expect(parseChatLinkHref('#/session/abc')).toEqual({ kind: 'chat', processId: 'abc' });
    });

    it('ignores other links', () => {
        expect(parseChatLinkHref('#repos/ws-1/chats')).toBeNull();
        expect(parseChatLinkHref('#repos/ws-1/chats/ralph/s1')).toBeNull();
        expect(parseChatLinkHref('#repos/ws-1/chats/ralph')).toBeNull();
        expect(parseChatLinkHref('#repos/ws-1/notes/a')).toBeNull();
        expect(parseChatLinkHref('https://example.com/#repos/ws-1/chats/x')).toBeNull();
        expect(parseChatLinkHref(null)).toBeNull();
    });
});

describe('parsePrLinkHref', () => {
    it('reads GitHub PR URLs, ignoring trailing parts', () => {
        expect(parsePrLinkHref('https://github.com/acme/app/pull/12')).toMatchObject({ provider: 'github', owner: 'acme', repo: 'app', number: 12 });
        expect(parsePrLinkHref('https://github.com/acme/app/pull/12/files?x=1')).toMatchObject({ number: 12 });
    });

    it('reads Azure DevOps PR URLs', () => {
        expect(parsePrLinkHref('https://dev.azure.com/org/My%20Proj/_git/repo/pullrequest/48213')).toMatchObject({
            provider: 'azure-devops', organization: 'org', project: 'My Proj', repo: 'repo', number: 48213,
        });
        expect(parsePrLinkHref('https://org.visualstudio.com/Proj/_git/repo/pullrequest/7')).toMatchObject({
            provider: 'azure-devops', organization: 'org', project: 'Proj', repo: 'repo', number: 7,
        });
    });

    it('ignores non-PR URLs', () => {
        expect(parsePrLinkHref('https://github.com/acme/app/issues/12')).toBeNull();
        expect(parsePrLinkHref('https://github.com/acme/app')).toBeNull();
        expect(parsePrLinkHref('#repos/a/chats/b')).toBeNull();
    });

    it('labels PRs', () => {
        const gh = parsePrLinkHref('https://github.com/acme/app/pull/12')!;
        const ado = parsePrLinkHref('https://dev.azure.com/org/proj/_git/repo/pullrequest/3')!;
        expect(prRepoLabel(gh)).toBe('acme/app #12');
        expect(prShortLabel(gh)).toBe('app #12');
        expect(prRepoLabel(ado)).toBe('proj/repo #3');
    });
});

describe('remoteMatchesPr', () => {
    const gh = parsePrLinkHref('https://github.com/Acme/App/pull/1')!;
    const ado = parsePrLinkHref('https://dev.azure.com/org/proj/_git/repo/pullrequest/3')!;

    it('matches GitHub remotes in https and ssh form', () => {
        expect(remoteMatchesPr('https://github.com/acme/app.git', gh)).toBe(true);
        expect(remoteMatchesPr('git@github.com:acme/app.git', gh)).toBe(true);
        expect(remoteMatchesPr('https://github.com/acme/other', gh)).toBe(false);
    });

    it('matches Azure DevOps remotes in every form', () => {
        expect(remoteMatchesPr('https://dev.azure.com/org/proj/_git/repo', ado)).toBe(true);
        expect(remoteMatchesPr('https://user@dev.azure.com/org/proj/_git/repo', ado)).toBe(true);
        expect(remoteMatchesPr('git@ssh.dev.azure.com:v3/org/proj/repo', ado)).toBe(true);
        expect(remoteMatchesPr('https://org.visualstudio.com/proj/_git/repo', ado)).toBe(true);
        expect(remoteMatchesPr('https://dev.azure.com/org/proj/_git/other', ado)).toBe(false);
        expect(remoteMatchesPr(null, ado)).toBe(false);
    });
});

describe('isBareLink', () => {
    it('is true only when the text is the URL itself', () => {
        expect(isBareLink('https://github.com/a/b/pull/1/', 'https://github.com/a/b/pull/1')).toBe(true);
        expect(isBareLink('PR 1', 'https://github.com/a/b/pull/1')).toBe(false);
    });
});

describe('prChipState', () => {
    it('maps GitHub and Azure DevOps statuses', () => {
        expect(prChipState('open')).toBe('open');
        expect(prChipState('active')).toBe('open');
        expect(prChipState('draft')).toBe('draft');
        expect(prChipState('merged')).toBe('merged');
        expect(prChipState('completed')).toBe('merged');
        expect(prChipState('abandoned')).toBe('closed');
        expect(prChipState(undefined)).toBeNull();
    });
});

describe('chatChipInfo', () => {
    it('follows the Projects look stage rules', () => {
        expect(chatChipInfo({ status: 'running' }).stage).toBe('working');
        expect(chatChipInfo({ status: 'completed', pendingAskUser: [{}] }).stage).toBe('waiting');
        expect(chatChipInfo({ status: 'failed' }).stage).toBe('failed');
        expect(chatChipInfo({ status: 'completed' }).stage).toBe('idle');
        expect(chatChipInfo({ status: 'completed' }, 1)).toMatchObject({ stage: 'review', label: 'Ready for review' });
        // Stop interrupts a chat; it does not resolve it.
        expect(chatChipInfo({ status: 'cancelled' })).toMatchObject({ stage: 'stopped', label: 'Stopped' });
        expect(chatChipInfo({ status: 'cancelled', metadata: { threadResolution: { resolved: true, at: '2026-01-02T00:00:00Z' } }, lastEventAt: '2026-01-01T00:00:00Z' }).stage).toBe('resolved');
    });

    it('is resolved when marked resolved with no later activity', () => {
        const metadata = { threadResolution: { resolved: true, at: '2026-01-02T00:00:00Z' } };
        expect(chatChipInfo({ status: 'completed', lastEventAt: '2026-01-01T00:00:00Z', metadata }).stage).toBe('resolved');
        expect(chatChipInfo({ status: 'completed', lastEventAt: '2026-01-03T00:00:00Z', metadata }).stage).toBe('idle');
    });

    it('reports the last activity', () => {
        expect(chatChipInfo({ status: 'completed', startTime: 'a', lastEventAt: 'b' }).activityAt).toBe('b');
    });
});
