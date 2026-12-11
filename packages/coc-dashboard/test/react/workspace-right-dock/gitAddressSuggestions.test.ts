import { describe, expect, it } from 'vitest';
import type { RepoGroupMember } from '../../../src/react/repos/repoGroupService';
import {
    clearGitAddressData, formatGitAddressForDisplay, getGitAddressData, gitAddressSuggestions,
    gitMemberDisplayRef, resolveGitAddressText, resolveGitMemberRef, setGitAddressData, type GitAddressData,
} from '../../../src/react/features/repo-detail/unified-right-panel/gitAddressSuggestions';

const member = (workspaceId: string, name?: string, extra: Partial<RepoGroupMember> = {}): RepoGroupMember => ({
    workspaceId, stale: false, ...(name ? { name, rootPath: `repos/${name}` } : {}), ...extra,
});
const members = [
    member('ws-1', 'shortcuts'),
    member('ws-2', 'tiptap-kit'),
    member('ws-3', 'docs'),
    member('ws-4', 'Docs'),
    member('ws-5', 'gone', { stale: true, staleReason: 'path-missing' }),
    member('ws-6'),
];
const data: GitAddressData = {
    commits: [
        { hash: 'a1b2c3d4e5f6', shortHash: 'a1b2c3d', subject: 'Fix login redirect' },
        { hash: 'ffee00112233', shortHash: 'ffee001', subject: 'Add Git address autocomplete' },
    ],
    branchRange: { commitCount: 2, baseRef: 'origin/main', branchName: 'feature' },
};

describe('friendly member names', () => {
    it('resolves an id, else a unique healthy name (case-insensitive)', () => {
        expect(resolveGitMemberRef('ws-2', members)).toBe('ws-2');
        expect(resolveGitMemberRef('Shortcuts', members)).toBe('ws-1');
        expect(resolveGitMemberRef('docs', members)).toBeUndefined(); // two members share it
        expect(resolveGitMemberRef('gone', members)).toBeUndefined(); // stale
        expect(resolveGitMemberRef('nope', members)).toBeUndefined();
        expect(resolveGitMemberRef('shortcuts', undefined)).toBeUndefined();
    });

    it('shows a name only when it resolves back to that member alone', () => {
        expect(gitMemberDisplayRef('ws-1', members)).toBe('shortcuts');
        expect(gitMemberDisplayRef('ws-3', members)).toBe('ws-3');
        expect(gitMemberDisplayRef('ws-6', members)).toBe('ws-6');
        expect(gitMemberDisplayRef('ws-1', undefined)).toBe('ws-1');
        // A name that is another member's id would be read back as that member.
        expect(gitMemberDisplayRef('ws-a', [member('ws-a', 'ws-b'), member('ws-b', 'other')])).toBe('ws-a');
    });

    it('formats for display and resolves typed text back to the id form', () => {
        const address = { kind: 'git' as const, gitMemberId: 'ws-1', view: { type: 'branch-range' as const } };
        expect(formatGitAddressForDisplay(address, members)).toBe('coc://git/member/shortcuts/branch-range');
        expect(resolveGitAddressText('coc://git/member/SHORTCUTS/branch-range', members)).toBe('coc://git/member/ws-1/branch-range');
        expect(resolveGitAddressText('coc://git/member/ws-1/abc1234', members)).toBe('coc://git/member/ws-1/abc1234');
        expect(resolveGitAddressText('coc://git/member/docs', members)).toBe('coc://git/member/docs');
        expect(resolveGitAddressText('https://example.test/', members)).toBe('https://example.test/');
        expect(resolveGitAddressText('coc://notes', members)).toBe('coc://notes');
    });
});

describe('gitAddressSuggestions', () => {
    const input = { members, currentMemberId: 'ws-1', data };

    it('lists other healthy repos (capped), views, then commits for an empty query', () => {
        const rows = gitAddressSuggestions('', input);
        expect(rows.map(row => [row.group, row.title])).toEqual([
            ['Repositories', 'tiptap-kit'],
            ['Repositories', 'docs'],
            ['Repositories', 'Docs'],
            ['Repositories', 'ws-6'],
            ['Views', 'Branch changes'],
            ['Views', 'Uncommitted changes'],
            ['Commits', 'Fix login redirect'],
            ['Commits', 'Add Git address autocomplete'],
        ]);
        expect(rows[0].url).toBe('coc://git/member/tiptap-kit/branch-range');
        expect(rows[1].url).toBe('coc://git/member/ws-3/branch-range');
        expect(rows[4]).toMatchObject({ url: 'coc://git/member/shortcuts/branch-range', detail: 'feature · 2 commits vs origin/main' });
        expect(rows[5].url).toBe('coc://git/member/shortcuts/working-changes');
        expect(rows[6]).toMatchObject({ url: 'coc://git/member/shortcuts/a1b2c3d4e5f6', detail: 'a1b2c3d' });
    });

    it('matches names, labels, subjects and hash prefixes by every word', () => {
        expect(gitAddressSuggestions('tiptap', input).map(row => row.title)).toEqual(['tiptap-kit']);
        expect(gitAddressSuggestions('login', input).map(row => row.title)).toEqual(['Fix login redirect']);
        expect(gitAddressSuggestions('FFEE', input).map(row => row.title)).toEqual(['Add Git address autocomplete']);
        expect(gitAddressSuggestions('uncommitted', input).map(row => row.title)).toEqual(['Uncommitted changes']);
        expect(gitAddressSuggestions('git autocomplete', input).map(row => row.title)).toEqual(['Add Git address autocomplete']);
        expect(gitAddressSuggestions('zzz', input)).toEqual([]);
    });

    it('matches a typed coc:// address by prefix', () => {
        expect(gitAddressSuggestions('coc://git/member/shortcuts/w', input).map(row => row.title)).toEqual(['Uncommitted changes']);
    });

    it('a single repo shows views and commits with member-less addresses; no data means repos only', () => {
        const rows = gitAddressSuggestions('', { data });
        expect(rows[0]).toMatchObject({ title: 'Branch changes', url: 'coc://git/branch-range' });
        expect(rows.some(row => row.group === 'Repositories')).toBe(false);
        expect(gitAddressSuggestions('', { members, currentMemberId: 'ws-1', data: null }).every(row => row.group === 'Repositories')).toBe(true);
        expect(gitAddressSuggestions('', { data: { commits: [], branchRange: null } }).map(row => row.title)).toEqual(['Uncommitted changes']);
    });
});

describe('address data store', () => {
    it('keeps the newest publish when an older one clears', () => {
        const first: GitAddressData = { commits: [], branchRange: null };
        const second: GitAddressData = { commits: [], branchRange: null };
        setGitAddressData('ws-x', first);
        setGitAddressData('ws-x', second);
        clearGitAddressData('ws-x', first);
        expect(getGitAddressData('ws-x')).toBe(second);
        clearGitAddressData('ws-x', second);
        expect(getGitAddressData('ws-x')).toBeNull();
    });
});
