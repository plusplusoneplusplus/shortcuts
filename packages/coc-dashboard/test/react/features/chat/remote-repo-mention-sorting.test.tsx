/**
 * @vitest-environment jsdom
 *
 * Ranking of remote repos in the composer's `#` picker: recently picked repos
 * first (browser-local history), then repos that share a git remote URL or a
 * name with the group's repos, then A to Z; server sections follow their best row.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { repoMentionText, type RepoMentionEntry } from '../../../../src/react/features/chat/RepoMentionMenu';
import {
    buildRemoteRepoMentionEntries,
    buildRepoMentionRelated,
    useRepoMentionEntries,
} from '../../../../src/react/features/chat/hooks/useRepoMentionEntries';
import { useRepoMentions } from '../../../../src/react/features/chat/hooks/useRepoMentions';
import {
    REPO_MENTION_RECENTS_CAP,
    REPO_MENTION_RECENTS_KEY,
    addRepoMentionRecent,
    loadRepoMentionRecents,
    recordRepoMentionPick,
    repoMentionRecentMap,
} from '../../../../src/react/features/chat/hooks/repoMentionRecents';
import type { RepoData } from '../../../../src/react/repos/repoGrouping';
import type { RepoGroupMember } from '../../../../src/react/repos/repoGroupService';

let mockRepos: RepoData[] = [];
vi.mock('../../../../src/react/contexts/ReposContext', () => ({
    useReposOptional: () => ({ repos: mockRepos }),
}));

function remoteRepo(name: string, serverLabel: string, serverId: string, remoteUrl?: string): RepoData {
    return {
        workspace: {
            id: `ws-${name}`, name, rootPath: `/r/${name}`, baseUrl: `http://h-${serverId}`,
            remote: { baseUrl: `http://h-${serverId}`, serverId, serverLabel, offline: false, connection: 'online', queue: 'idle' },
        },
        ...(remoteUrl ? { gitInfo: { branch: 'main', dirty: false, isGitRepo: true, remoteUrl } } : {}),
    } as unknown as RepoData;
}

function localRepo(id: string, name: string, remoteUrl?: string): RepoData {
    return { workspace: { id, name, rootPath: `/l/${name}`, ...(remoteUrl ? { remoteUrl } : {}) } } as unknown as RepoData;
}

const handles = (entries: RepoMentionEntry[]) => entries.map(e => repoMentionText(e));

beforeEach(() => {
    window.localStorage.clear();
    mockRepos = [];
});

describe('repoMentionRecents', () => {
    it('moves a re-pick to the front and caps the list', () => {
        let list = addRepoMentionRecent([], 'a', 1);
        list = addRepoMentionRecent(list, 'b', 2);
        list = addRepoMentionRecent(list, 'a', 3);
        expect(list).toEqual([{ id: 'a', at: 3 }, { id: 'b', at: 2 }]);
        for (let i = 0; i < REPO_MENTION_RECENTS_CAP + 5; i++) list = addRepoMentionRecent(list, `x${i}`, 10 + i);
        expect(list).toHaveLength(REPO_MENTION_RECENTS_CAP);
        expect(addRepoMentionRecent(list, '', 99)).toHaveLength(REPO_MENTION_RECENTS_CAP);
    });

    it('persists picks and ignores corrupt storage', () => {
        recordRepoMentionPick('remote:s1:ws-a', 5);
        expect(loadRepoMentionRecents()).toEqual([{ id: 'remote:s1:ws-a', at: 5 }]);
        window.localStorage.setItem(REPO_MENTION_RECENTS_KEY, '{nope');
        expect(loadRepoMentionRecents()).toEqual([]);
        window.localStorage.setItem(REPO_MENTION_RECENTS_KEY, JSON.stringify([{ id: 'ok', at: 1 }, { id: 3 }, null]));
        expect(loadRepoMentionRecents()).toEqual([{ id: 'ok', at: 1 }]);
    });

    it('maps each id to its latest pick', () => {
        expect(repoMentionRecentMap([{ id: 'a', at: 1 }, { id: 'a', at: 4 }]).get('a')).toBe(4);
    });
});

describe('buildRemoteRepoMentionEntries ranking', () => {
    const repos = [
        remoteRepo('zeta', 'Work Mac', 's1'),
        remoteRepo('alpha', 'Work Mac', 's1'),
        remoteRepo('api', 'Lab', 's2'),
        remoteRepo('web', 'Lab', 's2', 'git@github.com:acme/web.git'),
        remoteRepo('coc', 'Lab', 's2'),
    ];

    it('without hints keeps first-seen server order, then name', () => {
        expect(handles(buildRemoteRepoMentionEntries(repos))).toEqual([
            'alpha@work-mac', 'zeta@work-mac', 'api@lab', 'coc@lab', 'web@lab',
        ]);
    });

    it('puts the most recently picked first, and moves its server up', () => {
        const recents = new Map([['remote:s2:ws-web', 10], ['remote:s1:ws-zeta', 5], ['remote:s2:ws-api', 20]]);
        expect(handles(buildRemoteRepoMentionEntries(repos, { recents }))).toEqual([
            'api@lab', 'web@lab', 'coc@lab', 'zeta@work-mac', 'alpha@work-mac',
        ]);
    });

    it('ranks a same remote URL above a same name, above the rest', () => {
        const ranking = {
            relatedUrls: new Set(['github.com/acme/web']),
            relatedNames: new Set(['coc']),
        };
        expect(handles(buildRemoteRepoMentionEntries(repos, ranking))).toEqual([
            'web@lab', 'coc@lab', 'api@lab', 'alpha@work-mac', 'zeta@work-mac',
        ]);
    });

    it('lets pick history win over relatedness', () => {
        const ranking = {
            recents: new Map([['remote:s1:ws-alpha', 1]]),
            relatedUrls: new Set(['github.com/acme/web']),
        };
        expect(handles(buildRemoteRepoMentionEntries(repos, ranking))[0]).toBe('alpha@work-mac');
    });
});

describe('buildRepoMentionRelated', () => {
    it('collects member names and normalized remote URLs', () => {
        const members: RepoGroupMember[] = [
            { workspaceId: 'ws-l1', name: 'Web', stale: false },
            { workspaceId: 'ws-gone', stale: true, staleReason: 'workspace-removed' },
        ];
        const related = buildRepoMentionRelated(members, [localRepo('ws-l1', 'Web', 'https://github.com/acme/web.git')]);
        expect([...related.relatedNames!]).toEqual(['web']);
        expect([...related.relatedUrls!]).toEqual(['github.com/acme/web']);
    });
});

describe('picker end to end', () => {
    const members: RepoGroupMember[] = [{ workspaceId: 'ws-l1', name: 'web', stale: false }];

    it('orders by relatedness, then re-sorts after a pick', () => {
        mockRepos = [
            localRepo('ws-l1', 'web', 'https://github.com/acme/web'),
            remoteRepo('api', 'Lab', 's2'),
            remoteRepo('frontend', 'Lab', 's2', 'git@github.com:acme/web.git'),
            remoteRepo('core', 'Work Mac', 's1'),
        ];
        const entries = renderHook(() => useRepoMentionEntries(members, 'group:g1'));
        expect(handles(entries.result.current!)).toEqual(['web', 'frontend@lab', 'api@lab', 'core@work-mac']);

        const mentions = renderHook(() => useRepoMentions(entries.result.current, true));
        act(() => mentions.result.current.handleInputChange('#co', 3));
        act(() => mentions.result.current.selectMember('core@work-mac', '#co', () => {}));
        expect(loadRepoMentionRecents().map(e => e.id)).toEqual(['remote:s1:ws-core']);
        expect(handles(entries.result.current!)).toEqual(['web', 'core@work-mac', 'frontend@lab', 'api@lab']);

        // Picking a group member records nothing.
        act(() => mentions.result.current.handleInputChange('#we', 3));
        act(() => mentions.result.current.selectMember('web', '#we', () => {}));
        expect(loadRepoMentionRecents()).toHaveLength(1);
    });
});
