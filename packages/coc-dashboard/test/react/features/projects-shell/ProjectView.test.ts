/**
 * Tests for the Projects shell side panel's pure helpers: which threads it
 * lists for a project or a global chat, and search plus state grouping.
 */

import { describe, it, expect } from 'vitest';
import { groupThreads, panelThreads, scopeHasThreads, timeAgo } from '../../../../src/react/features/projects-shell/ProjectView';
import { buildChats, buildProjectSections } from '../../../../src/react/features/projects-shell/projectsModel';

const chats = buildChats([
    { id: 'c1', title: 'Add retry', promptPreview: 'Add retry to checkout', status: 'completed', startTime: '2026-12-10T10:00:00Z' },
    { id: 't1', title: 'Write tests', status: 'running', parentProcessId: 'c1', startTime: '2026-12-10T10:05:00Z' },
    { id: 'c2', title: 'Slow startup', status: 'failed', startTime: '2026-12-10T09:00:00Z' },
    { id: 'c3', title: 'Question', status: 'running', pendingAskUserCount: 1, startTime: '2026-12-10T08:00:00Z' },
]);
const project = buildProjectSections([{ id: 'group-p', name: 'P', virtual: true }])[0].projects[0];

describe('scopeHasThreads', () => {
    it('gives Threads and Context to projects only, not plain or single-repo chats', () => {
        expect(project.kind).toBe('group');
        expect(scopeHasThreads({ kind: 'project', project })).toBe(true);
        expect(scopeHasThreads({ kind: 'global' })).toBe(false);
        expect(scopeHasThreads({ kind: 'project', project: { ...project, kind: 'repo' } })).toBe(false);
    });
});

describe('panelThreads', () => {
    it('lists every chat and its started threads in a project', () => {
        const items = panelThreads(chats, { kind: 'project', project }, null);
        expect(items.map(i => i.id)).toEqual(['c1', 't1', 'c2', 'c3']);
        expect(items[0].subtitle).toBe('Add retry to checkout');
        expect(items[1].subtitle).toBe('Started by Add retry');
    });

    it('lists only the open global chat\'s started threads', () => {
        expect(panelThreads(chats, { kind: 'global' }, 't1').map(i => i.id)).toEqual(['t1']);
        expect(panelThreads(chats, { kind: 'global' }, 'c2')).toEqual([]);
        expect(panelThreads(chats, { kind: 'global' }, null)).toEqual([]);
    });
});

describe('groupThreads', () => {
    const items = panelThreads(chats, { kind: 'project', project }, null);

    it('groups by state in a fixed order and drops empty groups', () => {
        expect(groupThreads(items, '').map(g => [g.label, g.items.map(i => i.id)])).toEqual([
            ['Needs you', ['c3']],
            ['Working', ['t1']],
            ['Failed', ['c2']],
            ['Done', ['c1']],
        ]);
    });

    it('filters on title and subtitle, ignoring case', () => {
        expect(groupThreads(items, 'CHECKOUT').flatMap(g => g.items.map(i => i.id))).toEqual(['c1']);
        expect(groupThreads(items, 'started by').flatMap(g => g.items.map(i => i.id))).toEqual(['t1']);
        expect(groupThreads(items, 'nothing')).toEqual([]);
    });
});

describe('timeAgo', () => {
    it('formats minutes, hours and days', () => {
        const now = Date.parse('2026-12-10T12:00:00Z');
        expect(timeAgo('2026-12-10T12:00:00Z', now)).toBe('now');
        expect(timeAgo('2026-12-10T11:30:00Z', now)).toBe('30m');
        expect(timeAgo('2026-12-10T06:00:00Z', now)).toBe('6h');
        expect(timeAgo('2026-12-07T12:00:00Z', now)).toBe('3d');
        expect(timeAgo(undefined, now)).toBe('');
    });
});
