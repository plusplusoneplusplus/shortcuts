import { cocPageKindOf } from './unifiedPanelAddresses';
import type { UnifiedPanelTab } from './unifiedPanelTabsModel';

/**
 * The strip's fixed sections, in display order: the chat's Automation page,
 * Git pages, Canvas and Artifact pages, then every other tab.
 */
export type UnifiedTabStripSection = 'automation' | 'git' | 'canvas' | 'other';

export const UNIFIED_TAB_STRIP_SECTIONS: readonly UnifiedTabStripSection[] = ['automation', 'git', 'canvas', 'other'];

export function stripSectionForTab(tab: Pick<UnifiedPanelTab, 'browserUrl'>): UnifiedTabStripSection {
    switch (cocPageKindOf(tab.browserUrl)) {
        case 'automation': return 'automation';
        case 'git': return 'git';
        case 'canvas':
        case 'artifact':
            return 'canvas';
        default: return 'other';
    }
}

/** Non-empty sections in display order; each keeps its tabs' saved order. */
export function stripSections(tabs: readonly UnifiedPanelTab[]): { section: UnifiedTabStripSection; tabs: UnifiedPanelTab[] }[] {
    return UNIFIED_TAB_STRIP_SECTIONS.flatMap(section => {
        const members = tabs.filter(tab => stripSectionForTab(tab) === section);
        return members.length ? [{ section, tabs: members }] : [];
    });
}

/** `tabs` in strip order: by section, saved order within a section. */
export function orderStripTabs(tabs: readonly UnifiedPanelTab[]): UnifiedPanelTab[] {
    return stripSections(tabs).flatMap(entry => entry.tabs);
}

/** Whether moving `fromId` next to `toId` would cross a section (or either is missing). */
export function isSectionBoundaryMove(tabs: readonly UnifiedPanelTab[], fromId: string, toId: string): boolean {
    const from = tabs.find(tab => tab.id === fromId);
    const to = tabs.find(tab => tab.id === toId);
    return !from || !to || stripSectionForTab(from) !== stripSectionForTab(to);
}
