/**
 * Project status for the Projects page cards: built from each project's chat
 * feed and the Inbox's sandbox threads, with no reads of its own. An offline
 * project keeps its last status.
 */

import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import type { RepoGroupChatFeedModel } from '../../../../src/react/repos/repoGroupChatFeed';
import type { InboxItem } from '../../../../src/react/features/projects-shell/InboxView';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const feedState: { model: RepoGroupChatFeedModel | null } = { model: null };
vi.mock('../../../../src/react/repos/useRepoGroupChatFeed', () => ({
    useRepoGroupChatFeed: () => ({ model: feedState.model, status: 'ready', loadingMore: false, loadMore: vi.fn(), refresh: vi.fn() }),
}));

import { formatResidualTasksStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { feedProjectStatus, mergeProjectStatuses, projectStatusParts, repoCountLabel } from '../../../../src/react/features/projects-shell/projectStatus';
import { ProjectActivityFeed } from '../../../../src/react/features/projects-shell/ProjectActivityFeed';

const row = (section: 'running' | 'queued' | 'history', item: Record<string, unknown>) =>
    ({ key: `local|g|${String(item.id)}`, serverKey: 'local', ownerWorkspaceId: 'g', ownerRole: 'group' as const, canonicalId: String(item.id), section, item });

function model(extra: Partial<RepoGroupChatFeedModel> = {}): RepoGroupChatFeedModel {
    return {
        groupId: 'group-a', serverKey: 'local', membershipKey: 'k',
        sources: [
            { workspaceId: 'group-a', role: 'group', available: true },
            { workspaceId: 'r1', role: 'member', available: true },
            { workspaceId: 'r2', role: 'member', available: true },
            { workspaceId: 'gone', role: 'member', available: false, stale: true },
        ],
        running: [], queued: [], history: [], hasMore: false,
        counts: { total: 0, running: 0, queued: 0, history: 0, byOwner: {}, partial: false },
        ...extra,
    };
}

const project = (selectionId: string, extra: Partial<ShellProject> = {}): ShellProject =>
    ({ selectionId, workspaceId: selectionId, name: selectionId, kind: 'group', ...extra });

describe('feedProjectStatus', () => {
    it('counts working and needs-you running chats, queued chats, newest activity and live member repos', () => {
        const status = feedProjectStatus(model({
            running: [row('running', { id: 'a', startedAt: '2026-01-01T10:00:00Z' }), row('running', { id: 'b', pendingAskUserCount: 2, startedAt: '2026-01-01T09:00:00Z' })],
            queued: [row('queued', { id: 'c', createdAt: '2026-01-01T11:00:00Z' })],
            history: [row('history', { id: 'd', endTime: '2026-01-01T08:00:00Z' })],
        }));
        expect(status).toEqual({ working: 1, needsYou: 1, queued: 1, lastActivityAt: '2026-01-01T11:00:00.000Z', repoCount: 2 });
    });

    it('reads numeric timestamps and leaves activity out when none is known', () => {
        expect(feedProjectStatus(model({ history: [row('history', { id: 'd', completedAt: Date.parse('2026-02-01T00:00:00Z') })] })).lastActivityAt)
            .toBe('2026-02-01T00:00:00.000Z');
        expect(feedProjectStatus(model()).lastActivityAt).toBeUndefined();
    });

    it('does not count a finished reply whose background work still runs as working, but keeps its activity', () => {
        const status = feedProjectStatus(model({
            running: [
                row('running', { id: 'srv', liveStatus: formatResidualTasksStatus([{ description: 'coc serve --port 4917' }]), startedAt: '2026-01-01T12:00:00Z' }),
                row('running', { id: 'busy', liveStatus: 'Running the tests', startedAt: '2026-01-01T10:00:00Z' }),
            ],
        }));
        expect(status).toMatchObject({ working: 1, needsYou: 0, lastActivityAt: '2026-01-01T12:00:00.000Z' });
        // Same rule as sandbox threads from the Inbox: only 'working' counts.
        expect(mergeProjectStatuses(new Map(), [
            { key: 's1', title: 'srv', state: 'residual', activityAt: '2026-01-01T12:00:00Z', sandbox: { project: project('group-a'), threadId: 't', linkId: 'l', where: 'x' } },
        ] as never).get('group-a')).toMatchObject({ working: 0 });
    });
});

describe('mergeProjectStatuses', () => {
    it('adds the Inbox sandbox threads to their project and ignores this server\'s own chats', () => {
        const p = project('group-a');
        const inbox: InboxItem[] = [
            { key: '1', title: 't1', state: 'working', activityAt: '2026-03-01T00:00:00Z', sandbox: { project: p, threadId: 's1', linkId: 'l1', where: 'x' } },
            { key: '2', title: 't2', state: 'needs-you', activityAt: '2026-02-01T00:00:00Z', sandbox: { project: p, threadId: 's2', linkId: 'l2', where: 'x' } },
            { key: '3', title: 't3', state: 'failed', activityAt: '2026-04-01T00:00:00Z', sandbox: { project: project('group-b'), threadId: 's3', linkId: 'l3', where: 'x' } },
            { key: '4', title: 'own', state: 'working', activityAt: '2026-05-01T00:00:00Z' },
        ];
        const feeds = new Map([['group-a', { working: 1, needsYou: 0, queued: 0, lastActivityAt: '2026-01-01T00:00:00Z', repoCount: 2 }]]);
        const merged = mergeProjectStatuses(feeds, inbox);
        expect(merged.get('group-a')).toEqual({ working: 2, needsYou: 1, queued: 0, lastActivityAt: '2026-03-01T00:00:00Z', repoCount: 2 });
        expect(merged.get('group-b')).toEqual({ working: 0, needsYou: 0, queued: 0, lastActivityAt: '2026-04-01T00:00:00Z' });
        expect(feeds.get('group-a')!.working).toBe(1);
    });
});

describe('projectStatusParts', () => {
    const now = Date.parse('2026-01-01T12:00:00Z');
    it('says counts only when non-zero, then time since activity', () => {
        expect(projectStatusParts({ working: 3, needsYou: 2, queued: 0, lastActivityAt: '2026-01-01T11:00:00Z' }, now).map(p => p.text))
            .toEqual(['3 working', '2 need you', 'Active 1h ago']);
        expect(projectStatusParts({ working: 0, needsYou: 0, queued: 1, lastActivityAt: '2026-01-01T12:00:00Z' }, now).map(p => p.text))
            .toEqual(['Active now']);
        expect(projectStatusParts({ working: 0, needsYou: 0, queued: 0 }, now)).toEqual([]);
        expect(projectStatusParts(undefined, now)).toEqual([]);
    });
    it('labels repo counts', () => {
        expect(repoCountLabel(1)).toBe('1 repo');
        expect(repoCountLabel(0)).toBe('0 repos');
        expect(repoCountLabel(undefined)).toBeNull();
    });
});

describe('ProjectActivityFeed', () => {
    it('reports feed status, keeps it while the feed is off (offline), and clears it on unmount', () => {
        const onChange = vi.fn();
        feedState.model = model({ running: [row('running', { id: 'a', startedAt: '2026-01-01T10:00:00Z' })] });
        const p = project('remote:srv:group-a', { workspaceId: 'group-a', baseUrl: 'http://srv', serverId: 'srv' });
        const view = render(<ProjectActivityFeed project={p} onChange={onChange} />);
        expect(onChange).toHaveBeenLastCalledWith('remote:srv:group-a', expect.objectContaining({ working: 1, repoCount: 2 }));
        onChange.mockClear();
        feedState.model = null;
        view.rerender(<ProjectActivityFeed project={{ ...p, offline: true }} onChange={onChange} />);
        expect(onChange).not.toHaveBeenCalled();
        view.unmount();
        expect(onChange).toHaveBeenCalledWith('remote:srv:group-a', undefined);
    });
});
