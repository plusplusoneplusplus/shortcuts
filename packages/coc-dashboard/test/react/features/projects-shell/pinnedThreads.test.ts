/**
 * Tests for pinned threads in the Projects look: the sidebar's merged Pinned
 * list (chats pinned on this server plus pinned sandbox threads), and the
 * pin time each Threads row carries, with pins made here shown at once.
 */

import { describe, it, expect } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { ChatKind, SandboxChatSchema } from '@plusplusoneplusplus/coc-api';
import { sandboxThread as thread, ts } from '../../../helpers/sandbox-rpc';
import { buildPinnedThreads, type PinnedChatRow } from '../../../../src/react/features/projects-shell/usePinnedThreads';
import { panelThreads, withPinOverrides } from '../../../../src/react/features/projects-shell/ProjectView';
import { buildChats, buildProjectSections } from '../../../../src/react/features/projects-shell/projectsModel';
import type { ThreadItem } from '../../../../src/react/features/projects-shell/ThreadList';

const sections = buildProjectSections(
    [{ id: 'group-p', name: 'Payments', virtual: true }],
    [{ id: 'group-r', name: 'Remote', virtual: true, baseUrl: 'http://devbox', remote: { serverId: 'd', serverLabel: 'devbox' } }],
);
const projects = sections.flatMap(s => s.projects);
const local = projects.find(p => p.workspaceId === 'group-p')!;
const remote = projects.find(p => p.workspaceId === 'group-r')!;

const chat = (id: string, fields: Partial<PinnedChatRow['summary']>, kind = ChatKind.THREAD): PinnedChatRow => ({
    kind, summary: { id, title: id, status: 'completed', startTime: '2026-12-01T00:00:00Z', ...fields },
});

describe('buildPinnedThreads', () => {
    it('merges pinned chats and sandbox threads, newest pin first, each opening where it lives', () => {
        const link = thread({
            id: 'l1', projectId: 'group-p', title: 'Fix the build', chatStatus: 'running', pinnedAt: ts('2026-12-12T09:00:00Z'),
            sandboxChats: [
                create(SandboxChatSchema, { chatId: 'c9', title: 'Write the tests', status: 'completed', pinnedAt: ts('2026-12-12T11:00:00Z') }),
                create(SandboxChatSchema, { chatId: 'c8', title: 'Not pinned', status: 'completed' }),
            ],
        });
        const list = buildPinnedThreads(
            [
                chat('g1', { workspaceId: 'global-workspace-00', pinnedAt: '2026-12-12T10:00:00Z' }, ChatKind.CHAT),
                chat('t1', { workspaceId: 'group-p', pinnedAt: '2026-12-12T08:00:00Z', status: 'running', pendingAskUserCount: 1 }),
                chat('o1', { workspaceId: 'group-p', pinnedAt: '2026-12-12T07:00:00Z' }, ChatKind.PROJECT_CHAT),
            ],
            [{ project: local, links: [link] }],
            projects,
        );
        expect(list.map(t => [t.key, t.threadId, t.title, t.state, t.project?.workspaceId ?? null, t.href])).toEqual([
            ['group-p|sandbox:l1:c9', 'sandbox:l1:c9', 'Write the tests', 'done', 'group-p', '#repos/group-p/project?thread=sandbox%3Al1%3Ac9'],
            ['g1', 'g1', 'g1', 'done', null, '#repos/global-workspace-00/chats/g1'],
            ['group-p|sandbox:l1', 'sandbox:l1', 'Fix the build', 'working', 'group-p', '#repos/group-p/project?thread=sandbox%3Al1'],
            ['t1', 't1', 't1', 'needs-you', 'group-p', '#repos/group-p/project?thread=t1'],
            // The project chat opens its project page.
            ['o1', 'o1', 'o1', 'done', 'group-p', '#repos/group-p/project'],
        ]);
    });

    it('skips unpinned or archived chats, and lists chats of unknown workspaces full width', () => {
        const list = buildPinnedThreads(
            [
                chat('a', { workspaceId: 'group-p' }),
                chat('b', { workspaceId: 'group-p', pinnedAt: '2026-12-12T08:00:00Z', archived: true }),
                chat('c', { workspaceId: 'group-gone', pinnedAt: '2026-12-12T08:00:00Z' }),
            ],
            [],
            projects,
        );
        expect(list.map(t => [t.threadId, t.project, t.href])).toEqual([['c', null, '#repos/group-gone/chats/c']]);
    });

    it('leaves out remote projects’ sandbox listings (their own server lists them)', () => {
        const link = thread({ id: 'l2', projectId: 'group-r', title: 'Remote', pinnedAt: ts('2026-12-12T09:00:00Z') });
        expect(buildPinnedThreads([], [{ project: remote, links: [link] }], projects)).toEqual([]);
    });
});

describe('Threads rows and pins', () => {
    const chats = buildChats([
        { id: 'c1', title: 'Add retry', status: 'completed', startTime: '2026-12-10T10:00:00Z', pinnedAt: '2026-12-11T10:00:00Z' },
        { id: 't1', title: 'Write tests', status: 'completed', parentProcessId: 'c1', startTime: '2026-12-10T10:05:00Z' },
    ]);

    it('carries each row’s pin time: local chats from their summary, sandbox rows from the listing', () => {
        const link = thread({
            id: 'l1', projectId: 'group-p', title: 'Sandbox job', pinnedAt: ts('2026-12-12T09:00:00Z'),
            sandboxChats: [create(SandboxChatSchema, { chatId: 'x1', title: 'Child', status: 'completed', pinnedAt: ts('2026-12-12T10:00:00Z') })],
        });
        const items = panelThreads(chats, { kind: 'project', project: local }, null, { sandbox: [link] });
        expect(items.map(i => [i.id, i.pinnedAt ?? null])).toEqual([
            ['c1', '2026-12-11T10:00:00Z'],
            ['t1', null],
            ['sandbox:l1', '2026-12-12T09:00:00.000Z'],
            ['sandbox:l1:x1', '2026-12-12T10:00:00.000Z'],
        ]);
    });

    it('shows pins and unpins made here before the listing catches up', () => {
        const items: ThreadItem[] = [
            { id: 'a', title: 'A', subtitle: '', state: 'done' },
            { id: 'b', title: 'B', subtitle: '', state: 'done', pinnedAt: '2026-12-01T00:00:00Z' },
            { id: 'c', title: 'C', subtitle: '', state: 'done', pinnedAt: '2026-12-02T00:00:00Z' },
        ];
        const next = withPinOverrides(items, { a: '2026-12-12T00:00:00Z', b: null, c: '2026-12-12T00:00:00Z' });
        expect(next.map(i => [i.id, i.pinnedAt ?? null])).toEqual([
            ['a', '2026-12-12T00:00:00Z'],
            ['b', null],
            // Already pinned: keeps its first pin time.
            ['c', '2026-12-02T00:00:00Z'],
        ]);
        expect('pinnedAt' in next[1]).toBe(false);
    });
});
