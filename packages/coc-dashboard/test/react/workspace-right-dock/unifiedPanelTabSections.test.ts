import { describe, expect, it } from 'vitest';
import {
    isSectionBoundaryMove, orderStripTabs, stripSectionForTab, stripSections,
} from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTabSections';
import { ALL_UNIFIED_TAB_KINDS, type UnifiedPanelTab, type UnifiedTabKind } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTabsModel';

const tab = (id: string, kind: UnifiedTabKind = 'file'): UnifiedPanelTab => ({
    id, kind, ownerWorkspaceId: 'workspace', chatId: 'chat', resourceId: id, label: id,
});
const page = (id: string, url: string): UnifiedPanelTab => ({ ...tab(id, 'browser'), browserUrl: url, chatId: null });

const automation = page('auto', 'coc://automation');
const git = page('git', 'coc://git/abc1234');
const canvas = page('canvas', 'coc://canvas/kusto-1');
const artifact = page('artifact', 'coc://artifact/plan-1');

describe('stripSectionForTab', () => {
    it('puts Automation, Git, and Canvas/Artifact pages in their own sections', () => {
        expect(stripSectionForTab(automation)).toBe('automation');
        expect(stripSectionForTab(git)).toBe('git');
        expect(stripSectionForTab(page('member-git', 'coc://git/member/repo-b/working-changes'))).toBe('git');
        expect(stripSectionForTab(canvas)).toBe('canvas');
        expect(stripSectionForTab(artifact)).toBe('canvas');
    });

    it.each(ALL_UNIFIED_TAB_KINDS)('puts a plain %s tab with everything else', kind => {
        expect(stripSectionForTab(tab('x', kind))).toBe('other');
    });

    it.each(['coc://todo', 'coc://notes/Plans/Release.md', 'coc://terminal', 'coc://settings', 'https://example.com', 'coc://nope'])(
        'puts %s with everything else', url => {
            expect(stripSectionForTab(page('x', url))).toBe('other');
        });
});

describe('stripSections / orderStripTabs', () => {
    it('orders Automation, Git, Canvas, then the rest, keeping saved order inside each section', () => {
        const saved = [tab('f1'), artifact, tab('w', 'browser'), git, canvas, tab('f2'), automation];
        expect(stripSections(saved).map(entry => [entry.section, entry.tabs.map(item => item.id)])).toEqual([
            ['automation', ['auto']],
            ['git', ['git']],
            ['canvas', ['artifact', 'canvas']],
            ['other', ['f1', 'w', 'f2']],
        ]);
        expect(orderStripTabs(saved).map(item => item.id)).toEqual(['auto', 'git', 'artifact', 'canvas', 'f1', 'w', 'f2']);
    });

    it('omits empty sections and never caps how many tabs show', () => {
        const many = Array.from({ length: 12 }, (_, index) => tab(`f${index}`));
        expect(stripSections(many)).toEqual([{ section: 'other', tabs: many }]);
        expect(stripSections([])).toEqual([]);
    });

    it('is stable: ordering an ordered list changes nothing', () => {
        const ordered = orderStripTabs([tab('a'), canvas, git, tab('b')]);
        expect(orderStripTabs(ordered)).toEqual(ordered);
    });
});

describe('isSectionBoundaryMove', () => {
    it('allows moves inside a section and rejects crossing one or a missing tab', () => {
        const tabs = [git, canvas, artifact, tab('f'), tab('w', 'browser')];
        expect(isSectionBoundaryMove(tabs, 'canvas', 'artifact')).toBe(false);
        expect(isSectionBoundaryMove(tabs, 'f', 'w')).toBe(false);
        expect(isSectionBoundaryMove(tabs, 'f', 'git')).toBe(true);
        expect(isSectionBoundaryMove(tabs, 'canvas', 'f')).toBe(true);
        expect(isSectionBoundaryMove(tabs, 'f', 'missing')).toBe(true);
        expect(isSectionBoundaryMove([], 'missing', 'missing')).toBe(true);
    });
});
