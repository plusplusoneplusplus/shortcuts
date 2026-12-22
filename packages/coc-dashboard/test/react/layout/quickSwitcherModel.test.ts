/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import {
    applyQuickSwitcherRecents,
    buildQuickSwitcherItems,
    chatTitleMatches,
    sandboxThreadHash,
    QUICK_SWITCHER_RECENT_LIMIT,
    recentBoost,
    isEditableTarget,
    isQuickSwitcherShortcut,
    rankQuickSwitcherItems,
    scoreMatch,
} from '../../../src/react/layout/quick-switcher/quickSwitcherModel';

const ws = (selectionId: string, label: string, extra: Partial<{ serverKind: string; serverLabel: string; online: boolean; workspaceId: string; type: 'repo' | 'group' }> = {}) => ({
    selectionId, workspaceId: extra.workspaceId ?? selectionId, label,
    serverLabel: extra.serverLabel ?? 'Local server', serverKind: extra.serverKind ?? 'local', online: extra.online ?? true,
    ...(extra.type ? { type: extra.type } : {}),
});
const HOUR = 60 * 60 * 1000;

describe('buildQuickSwitcherItems', () => {
    it('builds workspace, chat and page items with their hashes', () => {
        const items = buildQuickSwitcherItems(
            [ws('ws-1', 'shortcuts'), ws('remote:abc', 'api', { serverKind: 'url', serverLabel: 'Box', online: false, workspaceId: 'w9' })],
            [{ id: 'p 1', workspaceId: 'ws-1', customTitle: 'Fix login', title: 'raw' }],
            { localMachine: 'MBP' },
        );
        const byKey = new Map(items.map(i => [i.key, i]));
        expect(byKey.get('workspace:ws-1')).toMatchObject({ hash: '#repos/ws-1', detail: 'MBP' });
        expect(byKey.get('workspace:remote:abc')).toMatchObject({ detail: 'Box · remote · offline' });
        expect(byKey.get('chat:p 1')).toMatchObject({ label: 'Fix login', detail: 'shortcuts · MBP', hash: '#repos/ws-1/chats/p%201' });
        expect(byKey.get('page:admin')).toMatchObject({ label: 'Settings', hash: '#admin' });
    });

    it('marks a failed chat as Waiting with its retry time only when the limit has a known end', () => {
        const items = buildQuickSwitcherItems([ws('ws-1', 'shortcuts')], [
            { id: 'w', workspaceId: 'ws-1', status: 'failed', usageLimitRetryAt: '2026-12-14T09:07:00Z' },
            { id: 'f', workspaceId: 'ws-1', status: 'failed' },
        ]);
        const w = items.find(i => i.key === 'chat:w');
        expect(w?.detail).toMatch(/^Waiting · Retries at .*:07/);
        expect(w?.attention).toBeUndefined();
        expect(items.find(i => i.key === 'chat:f')?.attention).toBe('Failed');
    });

    it('uses Inbox state, resolution and failure activity for plain chats', () => {
        const now = Date.parse('2026-12-14T06:00:00Z');
        const chats = [
            { id: 'decision', workspaceId: 'w', status: 'completed', openDecisionCount: 1 },
            { id: 'cancelled', workspaceId: 'w', status: 'cancelled', pendingAskUserCount: 1 },
            { id: 'resolved', workspaceId: 'w', pendingAskUserCount: 1, activityAt: '2026-12-14T04:00:00Z', resolution: { resolved: true, at: '2026-12-14T05:00:00Z' } },
            { id: 'reopened', workspaceId: 'w', pendingAskUserCount: 1, activityAt: '2026-12-14T05:30:00Z', resolution: { resolved: true, at: '2026-12-14T05:00:00Z' } },
            { id: 'old', workspaceId: 'w', status: 'failed', startTime: '2026-12-12T06:00:00Z', lastEventAt: '2026-12-14T05:00:00Z' },
            { id: 'new', workspaceId: 'w', status: 'failed', activityAt: '2026-12-14T05:00:00Z' },
        ];
        const results = rankQuickSwitcherItems(buildQuickSwitcherItems([], chats), '', undefined, now);
        expect(results.filter(result => result.section === 'Needs attention').map(result => result.item.key).sort())
            .toEqual(['chat:decision', 'chat:new', 'chat:reopened']);
    });

    it('labels repo groups as projects and falls back to "This machine"', () => {
        const items = buildQuickSwitcherItems([ws('g1', 'Team', { type: 'group' })], [{ id: 'c', workspaceId: 'unknown' }]);
        expect(items.find(i => i.key === 'workspace:g1')).toMatchObject({ kindLabel: 'Project', detail: 'This machine' });
        expect(items.find(i => i.key === 'chat:c')).toMatchObject({ detail: 'This machine' });
    });


    it('shows a local project\'s own chat as the project and routes it to the project page in the Projects look', () => {
        const workspaces = [ws('group-coc', 'CoC', { type: 'group' }), ws('ws-1', 'shortcuts')];
        const chats = [
            { id: 'own', workspaceId: 'group-coc', title: 'Started simple chat in remote sandbox' },
            { id: 'thread', workspaceId: 'group-coc', title: 'A thread' },
            { id: 'own', workspaceId: 'ws-1', title: 'dupe id elsewhere' },
            { id: 'plain', workspaceId: 'ws-1', title: 'Plain chat' },
        ];
        const projectChats = new Map([['group-coc', 'own']]);
        const shell = buildQuickSwitcherItems(workspaces, chats, { localMachine: 'MBP', projectsShell: true, projectChats });
        expect(shell.find(i => i.key === 'chat:own')).toMatchObject({ label: 'CoC', detail: 'Project chat', hash: '#repos/group-coc/project' });
        expect(shell.find(i => i.key === 'chat:thread')).toMatchObject({ label: 'A thread', detail: 'CoC · MBP', hash: '#repos/group-coc/chats/thread' });
        expect(shell.find(i => i.key === 'chat:plain')).toMatchObject({ label: 'Plain chat', hash: '#repos/ws-1/chats/plain' });
        const classic = buildQuickSwitcherItems(workspaces, chats, { localMachine: 'MBP', projectChats });
        expect(classic.find(i => i.key === 'chat:own')).toMatchObject({ label: 'CoC', detail: 'Project chat', hash: '#repos/group-coc/chats/own' });
        const unknown = buildQuickSwitcherItems(workspaces, chats, { localMachine: 'MBP', projectsShell: true });
        expect(unknown.find(i => i.key === 'chat:own')).toMatchObject({ label: 'Started simple chat in remote sandbox', hash: '#repos/group-coc/chats/own' });
    });

    it('uses only supported Projects shell destinations', () => {
        const items = buildQuickSwitcherItems([], [], { projectsShell: true });
        expect(items.find(item => item.label === 'New chat')?.hash).toBe('#repos/global-workspace-00/chats');
        expect(items.find(item => item.label === 'Scheduled')?.hash).toBe('#scheduled');
        expect(items.some(item => item.hash === '#logs')).toBe(false);
    });
    it('skips archived, child and malformed chats and falls back to a title', () => {
        const items = buildQuickSwitcherItems([], [
            { id: 'a', workspaceId: 'w', archived: true },
            { id: 'b', workspaceId: 'w', parentProcessId: 'a' },
            { id: '', workspaceId: 'w' },
            { id: 'c', workspaceId: 'w' },
            { id: 'c', workspaceId: 'w', title: 'dupe' },
        ]);
        const chats = items.filter(i => i.kind === 'chat');
        expect(chats.map(c => [c.key, c.label])).toEqual([['chat:c', 'Untitled chat']]);
    });
});

describe('scoreMatch', () => {
    it('ranks exact > prefix > word start > substring > subsequence', () => {
        const exact = scoreMatch('chat', 'chat')!;
        const prefix = scoreMatch('chat', 'chatbot')!;
        const word = scoreMatch('chat', 'my chat')!;
        const sub = scoreMatch('chat', 'webchats')!;
        const seq = scoreMatch('cht', 'cohort')!;
        expect(exact).toBeGreaterThan(prefix);
        expect(prefix).toBeGreaterThan(word);
        expect(word).toBeGreaterThan(sub);
        expect(sub).toBeGreaterThan(seq);
        expect(scoreMatch('xyz', 'chat')).toBeNull();
    });
});

describe('rankQuickSwitcherItems', () => {
    const items = buildQuickSwitcherItems([ws('w1', 'alpha'), ws('w2', 'beta')], [
        { id: 'old', workspaceId: 'w1', title: 'alpha notes', lastEventAt: '2026-01-01T00:00:00Z' },
        { id: 'new', workspaceId: 'w1', title: 'release prep', activityAt: '2026-12-01T00:00:00Z' },
    ]);

    it('offers recent chats, actions and workspaces for an empty query', () => {
        const results = rankQuickSwitcherItems(items, '');
        const keys = results.map(r => r.item.key);
        expect(keys.slice(0, 2)).toEqual(['chat:new', 'chat:old']);
        expect(keys[2]).toMatch(/^page:/);
        expect(results.slice(0, 3).map(r => r.section)).toEqual(['Recents', 'Recents', 'Actions']);
        expect(keys.slice(-2)).toEqual(['workspace:w1', 'workspace:w2']);
    });

    it('puts recently used items first in a Recent section, newest first, without duplicates', () => {
        const now = Date.parse('2026-12-11T12:00:00Z');
        const used = applyQuickSwitcherRecents(items, [
            { hash: '#admin/server', at: now - 3 * HOUR },
            { hash: '#repos/w1/chats/old', at: now - HOUR },
            { hash: '#repos/w2/git', at: now - 2 * HOUR },
        ]);
        const results = rankQuickSwitcherItems(used, '', undefined, now);
        expect(results.slice(0, 3).map(r => [r.item.key, r.section])).toEqual([
            ['chat:old', 'Recents'], ['workspace:w2', 'Recents'], ['page:admin', 'Recents'],
        ]);
        expect(results[3]).toMatchObject({ item: { key: 'chat:new' }, section: 'Recents' });
        expect(results.at(-1)).toMatchObject({ item: { key: 'workspace:w1' }, section: 'Projects & repos' });
        expect(results.filter(r => r.item.key === 'workspace:w2')).toHaveLength(1);
        // Visiting a chat does not count as using its workspace.
        expect(used.find(i => i.key === 'workspace:w1')?.lastUsed).toBeUndefined();
    });

    it('caps the Recent section', () => {
        const many = buildQuickSwitcherItems(Array.from({ length: 12 }, (_, i) => ws(`w${i}`, `ws ${i}`)), []);
        const used = applyQuickSwitcherRecents(many, many.filter(i => i.kind === 'workspace').map((i, n) => ({ hash: i.hash, at: 1000 + n })));
        const results = rankQuickSwitcherItems(used, '');
        expect(results.filter(r => r.section === 'Recents')).toHaveLength(QUICK_SWITCHER_RECENT_LIMIT);
        expect(results[0].item.key).toBe('workspace:w11');
    });

    it('boosts a recently used item over a near tie while typing, but not over a much better match', () => {
        const now = Date.parse('2026-12-11T12:00:00Z');
        const list = buildQuickSwitcherItems([ws('a', 'tiptap-react'), ws('b', 'tiptap-kit'), ws('c', 'kit')], []);
        expect(rankQuickSwitcherItems(list, 'tip', undefined, now)[0].item.key).toBe('workspace:b');
        const used = applyQuickSwitcherRecents(list, [{ hash: '#repos/a', at: now - HOUR }]);
        expect(rankQuickSwitcherItems(used, 'tip', undefined, now)[0].item.key).toBe('workspace:a');
        // Exact match "kit" still beats a recent substring match.
        const usedB = applyQuickSwitcherRecents(list, [{ hash: '#repos/b', at: now }]);
        expect(rankQuickSwitcherItems(usedB, 'kit', undefined, now)[0].item.key).toBe('workspace:c');
    });

    it('fades the recency boost by half each day', () => {
        const now = 10 * 24 * HOUR;
        expect(recentBoost(undefined, now)).toBe(0);
        expect(recentBoost(now - 24 * HOUR, now)).toBeCloseTo(recentBoost(now, now) / 2);
    });

    it('matches the machine name in the detail line', () => {
        const list = buildQuickSwitcherItems([ws('r', 'api', { serverKind: 'url', serverLabel: 'build-vm' }), ws('l', 'web')], []);
        expect(rankQuickSwitcherItems(list, 'build-vm').map(r => r.item.key)).toEqual(['workspace:r']);
    });

    it('filters and ranks by label', () => {
        const keys = rankQuickSwitcherItems(items, 'alp').map(r => r.item.key);
        expect(keys[0]).toBe('workspace:w1');
        expect(keys).toContain('chat:old');
        expect(keys).not.toContain('workspace:w2');
    });

    it('respects the limit', () => {
        expect(rankQuickSwitcherItems(items, '', 2)).toHaveLength(2);
    });
});

describe('keyboard helpers', () => {
    it('matches Ctrl+K and Cmd+K only', () => {
        const base = { key: 'k', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
        expect(isQuickSwitcherShortcut({ ...base, ctrlKey: true })).toBe(true);
        expect(isQuickSwitcherShortcut({ ...base, metaKey: true })).toBe(true);
        expect(isQuickSwitcherShortcut({ ...base, ctrlKey: true, shiftKey: true })).toBe(false);
        expect(isQuickSwitcherShortcut({ ...base, ctrlKey: true, metaKey: true })).toBe(false);
        expect(isQuickSwitcherShortcut(base)).toBe(false);
        expect(isQuickSwitcherShortcut({ ...base, key: 'j', ctrlKey: true })).toBe(false);
    });

    it('treats inputs and editors as editable', () => {
        const input = document.createElement('input');
        const div = document.createElement('div');
        const monaco = document.createElement('div');
        monaco.className = 'monaco-editor';
        const inner = document.createElement('span');
        monaco.appendChild(inner);
        expect(isEditableTarget(input)).toBe(true);
        expect(isEditableTarget(inner)).toBe(true);
        expect(isEditableTarget(div)).toBe(false);
        expect(isEditableTarget(null)).toBe(false);
    });
});

describe('typed search ranking', () => {
    const now = Date.UTC(2026, 11, 15);
    const chat = (id: string, label: string, hoursAgo: number) => ({ key: `chat:${id}`, kind: 'chat' as const, label, detail: 'shortcuts · MBP', hash: `#c/${id}`, recency: now - hoursAgo * HOUR });

    it('lists a chat only when its title holds every word, not loose letters in order', () => {
        expect(chatTitleMatches('restart', 'Preventing Stale Inbound Writes After Store Replacement')).toBe(false);
        expect(chatTitleMatches('store repl', 'Preventing Stale Inbound Writes After Store Replacement')).toBe(true);
        expect(chatTitleMatches('replacement store', 'Preventing Stale Inbound Writes After Store Replacement')).toBe(true);
        const items = [chat('stale', 'Preventing Stale Inbound Writes After Store Replacement', 1)];
        expect(rankQuickSwitcherItems(items, 'restart', undefined, now)).toEqual([]);
    });

    it('puts title matches above message matches, newest first in each', () => {
        const items = [
            chat('title-old', 'Restart the server', 50),
            chat('title-new', 'Server restart loop', 2),
            chat('msg-new', 'Fix login', 1),
            chat('msg-old', 'Tidy imports', 30),
        ];
        const hits = [
            { item: items[3], snippet: 'then <mark>restart</mark> it' },
            { item: items[2], snippet: 'after a <mark>restart</mark> the token' },
            // A title match with a message hit stays a title match, and carries its snippet.
            { item: items[0], snippet: 'we <mark>restart</mark> nightly' },
        ];
        const ranked = rankQuickSwitcherItems(items, 'restart', undefined, now, hits);
        expect(ranked.map(r => r.item.key)).toEqual(['chat:title-new', 'chat:title-old', 'chat:msg-new', 'chat:msg-old']);
        expect(ranked[1].item.snippet).toBe('we <mark>restart</mark> nightly');
        expect(ranked[2].item.snippet).toBe('after a <mark>restart</mark> the token');
    });

    it('keeps strong workspace matches first and adds message hits for chats not listed', () => {
        const items = [
            ...buildQuickSwitcherItems([ws('w', 'restart-svc')], [], { localMachine: 'MBP' }).filter(i => i.kind === 'workspace'),
            chat('t', 'Restart notes', 5),
        ];
        const unlisted = { key: 'chat:far', kind: 'chat' as const, label: 'Old chat', hash: '#c/far', recency: now - 900 * HOUR, recencyIsStart: true };
        const ranked = rankQuickSwitcherItems(items, 'restart', undefined, now, [{ item: unlisted, snippet: '<mark>restart</mark>' }]);
        expect(ranked.map(r => r.item.key)).toEqual(['workspace:w', 'chat:t', 'chat:far']);
        expect(ranked[2].item).toMatchObject({ snippet: '<mark>restart</mark>', recencyIsStart: true });
    });
});

describe('project sandbox threads', () => {
    const threads = [
        { projectSelectionId: 'group-coc', projectName: 'CoC', threadId: 'sandbox:link1', chatId: 'remote-chat', title: 'Restart flake on Box', activityAt: '2026-12-14T00:00:00Z', where: 'Sandbox on Box' },
        { projectSelectionId: 'group-coc', projectName: 'CoC', threadId: 'sandbox:link1:child', chatId: 'child', title: 'Child thread', activityAt: '2026-12-13T00:00:00Z', where: 'Sandbox on Box' },
    ];

    it('opens a sandbox thread in the project\'s Threads panel when wide, and its own page when narrow', () => {
        expect(sandboxThreadHash('group-coc', 'sandbox:link1', true)).toBe('#repos/group-coc/project?thread=sandbox%3Alink1');
        expect(sandboxThreadHash('group-coc', 'sandbox:link1', false)).toBe('#repos/group-coc/remote-chats/link1');
        expect(sandboxThreadHash('group-coc', 'sandbox:link1:child', false)).toBe('#repos/group-coc/remote-chats/link1/child');
    });

    it('lists threads by title with project, where and activity, scoped to the project', () => {
        const items = buildQuickSwitcherItems([], [], { sandboxThreads: threads, wide: true });
        expect(items.find(i => i.key === 'chat:remote-chat')).toMatchObject({
            kind: 'chat', label: 'Restart flake on Box', detail: 'CoC · Sandbox on Box',
            hash: '#repos/group-coc/project?thread=sandbox%3Alink1', recency: Date.parse('2026-12-14T00:00:00Z'),
        });
        const narrow = buildQuickSwitcherItems([], [], { sandboxThreads: threads, wide: false });
        expect(narrow.find(i => i.key === 'chat:child')?.hash).toBe('#repos/group-coc/remote-chats/link1/child');
        expect(rankQuickSwitcherItems(items, 'restart').map(r => r.item.key)).toEqual(['chat:remote-chat']);
    });

    it('opens a local sandbox chat as the project\'s thread instead of its sandbox workspace', () => {
        const items = buildQuickSwitcherItems([], [{ id: 'child', workspaceId: 'sandbox-abc', title: 'Child thread' }], { sandboxThreads: threads, wide: true });
        const rows = items.filter(i => i.key === 'chat:child');
        expect(rows).toHaveLength(1);
        expect(rows[0].hash).toBe('#repos/group-coc/project?thread=sandbox%3Alink1%3Achild');
    });
});
