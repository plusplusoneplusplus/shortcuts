/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import {
    buildQuickSwitcherItems,
    isEditableTarget,
    isQuickSwitcherShortcut,
    rankQuickSwitcherItems,
    scoreMatch,
} from '../../../../src/server/spa/client/react/layout/quick-switcher/quickSwitcherModel';

const ws = (selectionId: string, label: string, extra: Partial<{ serverKind: string; serverLabel: string; online: boolean; workspaceId: string }> = {}) => ({
    selectionId, workspaceId: extra.workspaceId ?? selectionId, label,
    serverLabel: extra.serverLabel ?? 'Local server', serverKind: extra.serverKind ?? 'local', online: extra.online ?? true,
});

describe('buildQuickSwitcherItems', () => {
    it('builds workspace, chat and page items with their hashes', () => {
        const items = buildQuickSwitcherItems(
            [ws('ws-1', 'shortcuts'), ws('remote:abc', 'api', { serverKind: 'url', serverLabel: 'Box', online: false, workspaceId: 'w9' })],
            [{ id: 'p 1', workspaceId: 'ws-1', customTitle: 'Fix login', title: 'raw' }],
        );
        const byKey = new Map(items.map(i => [i.key, i]));
        expect(byKey.get('workspace:ws-1')).toMatchObject({ hash: '#repos/ws-1', detail: 'Workspace' });
        expect(byKey.get('workspace:remote:abc')).toMatchObject({ detail: 'Workspace on Box (offline)' });
        expect(byKey.get('chat:p 1')).toMatchObject({ label: 'Fix login', detail: 'shortcuts', hash: '#repos/ws-1/chats/p%201' });
        expect(byKey.get('page:admin')).toMatchObject({ label: 'Settings', hash: '#admin' });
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

    it('orders an empty query as workspaces, recent chats, then pages', () => {
        const keys = rankQuickSwitcherItems(items, '').map(i => i.key);
        expect(keys.slice(0, 4)).toEqual(['workspace:w1', 'workspace:w2', 'chat:new', 'chat:old']);
        expect(keys[4]).toMatch(/^page:/);
    });

    it('filters and ranks by label', () => {
        const keys = rankQuickSwitcherItems(items, 'alp').map(i => i.key);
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
