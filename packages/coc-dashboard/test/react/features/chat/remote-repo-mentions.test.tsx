/**
 * @vitest-environment jsdom
 *
 * Remote servers' repos in the composer's `#` picker: the `#repo@server`
 * trigger, filtering on the handle, the rows built from the aggregated repo
 * list, and the per-server section headers.
 */
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { renderHook, act } from '@testing-library/react';
import { getRepoMentionContext } from '../../../../src/react/features/chat/slash-command-parser';
import {
    RepoMentionMenu,
    filterRepoMembers,
    remoteServerSlug,
    repoMentionText,
    type RepoMentionEntry,
} from '../../../../src/react/features/chat/RepoMentionMenu';
import { buildRemoteRepoMentionEntries } from '../../../../src/react/features/chat/hooks/useRepoMentionEntries';
import { useRepoMentions } from '../../../../src/react/features/chat/hooks/useRepoMentions';
import type { RepoData } from '../../../../src/react/repos/repoGrouping';

function remoteRepo(name: string, serverLabel: string, serverId: string, extra: Record<string, unknown> = {}): RepoData {
    const marker = {
        baseUrl: `http://127.0.0.1:${serverId.length}000`, serverId, serverLabel, offline: false,
        connection: 'online', queue: 'idle', ...(extra.remote as object ?? {}),
    };
    return {
        workspace: {
            id: `ws-${name}`, name, rootPath: `/r/${name}`, baseUrl: marker.baseUrl, remote: marker,
            ...(extra.virtual ? { virtual: true } : {}),
        },
    } as unknown as RepoData;
}

const localRepo = { workspace: { id: 'ws-local', name: 'local-repo', rootPath: '/l' } } as unknown as RepoData;

describe('remoteServerSlug', () => {
    it('matches the server-side rule', () => {
        expect(remoteServerSlug('Work Mac (Tunnel)')).toBe('work-mac-tunnel');
        expect(remoteServerSlug('lab')).toBe('lab');
        expect(remoteServerSlug('!!')).toBe('server');
    });
});

describe('getRepoMentionContext with a server suffix', () => {
    it('keeps the token open across `@`', () => {
        expect(getRepoMentionContext('see #api@wo', 11)).toEqual({ active: true, prefix: 'api@wo', startIndex: 4 });
    });
});

describe('buildRemoteRepoMentionEntries', () => {
    it('keeps online remote repos only, grouped by server and sorted by name', () => {
        const entries = buildRemoteRepoMentionEntries([
            localRepo,
            remoteRepo('web', 'Work Mac', 's1'),
            remoteRepo('api', 'Lab', 's2'),
            remoteRepo('core', 'Work Mac', 's1'),
            remoteRepo('old', 'Lab', 's2', { remote: { offline: true } }),
            remoteRepo('group-x', 'Lab', 's2', { virtual: true }),
        ]);
        expect(entries.map(e => repoMentionText(e))).toEqual(['core@work-mac', 'web@work-mac', 'api@lab']);
        expect(entries[0]).toMatchObject({ name: 'core', remoteServer: 'Work Mac', workspaceId: 'remote:s1:ws-core' });
    });
});

describe('filterRepoMembers with remote entries', () => {
    const entries: RepoMentionEntry[] = [
        { workspaceId: 'ws-api', name: 'api', stale: false },
        { workspaceId: 'remote:s1:ws-api', name: 'api', remoteServer: 'Work Mac', handle: 'api@work-mac' },
        { workspaceId: 'remote:s2:ws-api', name: 'api', remoteServer: 'Lab', handle: 'api@lab' },
    ];

    it('matches on the name for every row', () => {
        expect(filterRepoMembers(entries, 'ap')).toHaveLength(3);
    });

    it('narrows to one server once `@server` is typed', () => {
        expect(filterRepoMembers(entries, 'api@l').map(e => e.workspaceId)).toEqual(['remote:s2:ws-api']);
    });
});

describe('RepoMentionMenu remote sections', () => {
    const entries: RepoMentionEntry[] = [
        { workspaceId: 'ws-coc', name: 'coc', stale: false },
        { workspaceId: 'remote:s1:ws-a', name: 'a', remoteServer: 'Work Mac', handle: 'a@work-mac' },
        { workspaceId: 'remote:s1:ws-b', name: 'b', remoteServer: 'Work Mac', handle: 'b@work-mac' },
        { workspaceId: 'remote:s2:ws-c', name: 'c', remoteServer: 'Lab', handle: 'c@lab' },
    ];

    it('renders one header per server and inserts the handle on click', () => {
        Element.prototype.scrollIntoView = vi.fn();
        const onSelect = vi.fn();
        render(<RepoMentionMenu members={entries} onSelect={onSelect} onDismiss={() => {}} visible highlightIndex={0} />);
        expect(screen.getAllByTestId('repo-mention-remote-header').map(h => h.textContent)).toEqual([
            'Remote · Work Mac', 'Remote · Lab',
        ]);
        // Headers are not keyboard items.
        expect(document.querySelectorAll('[data-menu-item]')).toHaveLength(4);
        fireEvent.mouseDown(screen.getByTestId('repo-mention-item-c@lab'));
        expect(onSelect).toHaveBeenCalledWith('c@lab');
        fireEvent.mouseDown(screen.getByTestId('repo-mention-item-coc'));
        expect(onSelect).toHaveBeenLastCalledWith('coc');
    });
});

describe('useRepoMentions inserting a remote handle', () => {
    it('replaces the whole `#partial@srv` token', () => {
        const entries: RepoMentionEntry[] = [
            { workspaceId: 'remote:s2:ws-api', name: 'api', remoteServer: 'Lab', handle: 'api@lab' },
        ];
        const { result } = renderHook(() => useRepoMentions(entries, true));
        act(() => result.current.handleInputChange('fix #api@l', 10));
        expect(result.current.filteredMembers).toHaveLength(1);
        const setText = vi.fn();
        act(() => result.current.selectMember(repoMentionText(result.current.filteredMembers[0]), 'fix #api@l', setText));
        expect(setText).toHaveBeenCalledWith('fix #api@lab ');
    });
});
