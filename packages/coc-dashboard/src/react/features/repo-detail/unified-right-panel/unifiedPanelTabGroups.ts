import { moveRepoTabOrderToIndex } from '../../../repos/repoOrder';
import { cocPageKindOf } from './unifiedPanelAddresses';
import type { UnifiedPanelTab, UnifiedTabKind } from './unifiedPanelTabsModel';

export type UnifiedTabStripGroup = 'tools' | 'files' | 'web' | 'artifacts' | 'canvas';

export const UNIFIED_TAB_STRIP_GROUPS: readonly UnifiedTabStripGroup[] = ['tools', 'files', 'web', 'artifacts', 'canvas'];

/**
 * A saved group order made whole: unknown and repeated entries are dropped,
 * and groups it does not name follow in default order.
 */
export function normalizeGroupOrder(saved: unknown): UnifiedTabStripGroup[] {
    const named = Array.isArray(saved)
        ? saved.filter((group, index): group is UnifiedTabStripGroup =>
            UNIFIED_TAB_STRIP_GROUPS.includes(group) && saved.indexOf(group) === index)
        : [];
    return [...named, ...UNIFIED_TAB_STRIP_GROUPS.filter(group => !named.includes(group))];
}

/** Put `group` before `beforeGroup`, or last when `beforeGroup` is null. */
export function moveGroupInOrder(
    order: readonly UnifiedTabStripGroup[],
    group: UnifiedTabStripGroup,
    beforeGroup: UnifiedTabStripGroup | null,
): UnifiedTabStripGroup[] {
    const whole = normalizeGroupOrder(order);
    const rest = whole.filter(entry => entry !== group);
    const index = beforeGroup === null || beforeGroup === group ? rest.length : rest.indexOf(beforeGroup);
    if (beforeGroup === group || index < 0) return whole;
    return moveRepoTabOrderToIndex(whole, group, index) as UnifiedTabStripGroup[];
}

export function stripGroupForKind(kind: UnifiedTabKind): UnifiedTabStripGroup {
    switch (kind) {
        case 'work-items':
        case 'pull-requests':
            return 'tools';
        case 'file':
        case 'diff':
        case 'note':
        case 'paste':
        case 'external':
            return 'files';
        case 'browser':
        case 'html-page':
            return 'web';
        default: {
            const exhaustive: never = kind;
            return exhaustive;
        }
    }
}

/** Strip block for a tab. Artifact and Canvas pages get their own blocks; Notes and Git stay with Tools. */
export function stripGroupForTab(tab: Pick<UnifiedPanelTab, 'kind' | 'browserUrl'>): UnifiedTabStripGroup {
    const page = cocPageKindOf(tab.browserUrl);
    if (page === 'canvas') return 'canvas';
    if (page === 'artifact') return 'artifacts';
    if (page === 'notes' || page === 'git') return 'tools';
    return stripGroupForKind(tab.kind);
}

export interface GroupStripTabsOptions {
    activeId?: string | null;
    previewId?: string | null;
    pinnedId?: string | null;
    cap?: number;
    /** Saved block order; missing groups follow in default order. */
    order?: readonly UnifiedTabStripGroup[];
    folded: ReadonlySet<UnifiedTabStripGroup>;
    narrow: boolean;
    dirtyIds?: ReadonlySet<string>;
    errorIds?: ReadonlySet<string>;
}

export interface UnifiedTabStripGroupModel {
    group: UnifiedTabStripGroup;
    tabs: UnifiedPanelTab[];
    shown: UnifiedPanelTab[];
    hidden: UnifiedPanelTab[];
    hasActive: boolean;
    hiddenDirty: boolean;
    hiddenError: boolean;
}

export function groupStripTabs(
    tabs: readonly UnifiedPanelTab[],
    options: GroupStripTabsOptions,
): UnifiedTabStripGroupModel[] {
    const { activeId, previewId, pinnedId, folded, narrow, dirtyIds, errorIds } = options;
    const cap = Number.isFinite(options.cap) ? Math.max(0, Math.floor(options.cap!)) : 3;
    return normalizeGroupOrder(options.order).flatMap(group => {
        const members = tabs.filter(tab => stripGroupForTab(tab) === group);
        if (!members.length) return [];
        const hasActive = members.some(tab => tab.id === activeId);
        const selected = new Set<string>();
        const compact = folded.has(group) || (narrow && !hasActive);
        const priority = compact ? [pinnedId, hasActive ? activeId : null] : [pinnedId, activeId, previewId];
        for (const id of priority) {
            if (id != null && members.some(tab => tab.id === id)) selected.add(id);
        }
        if (!compact) {
            for (const tab of members) {
                if (selected.size >= cap) break;
                selected.add(tab.id);
            }
        }
        // Overflow selections occupy a stable trailing slot, not the position
        // where their saved descriptor happens to sit among the other survivors.
        const promoted = compact ? [] : [activeId, previewId].filter((id, index, ids): id is string =>
            id != null && selected.has(id) && ids.indexOf(id) === index
            && members.findIndex(tab => tab.id === id) >= cap);
        const shown = [
            ...members.filter(tab => selected.has(tab.id) && !promoted.includes(tab.id)),
            ...promoted.map(id => members.find(tab => tab.id === id)!),
        ];
        const hidden = members.filter(tab => !selected.has(tab.id));
        return [{
            group, tabs: members, shown, hidden, hasActive,
            hiddenDirty: hidden.some(tab => dirtyIds?.has(tab.id)),
            hiddenError: hidden.some(tab => errorIds?.has(tab.id)),
        }];
    });
}

export function isGroupBoundaryMove(tabs: readonly UnifiedPanelTab[], fromId: string, toId: string): boolean {
    const from = tabs.find(tab => tab.id === fromId);
    const to = tabs.find(tab => tab.id === toId);
    return !from || !to || stripGroupForTab(from) !== stripGroupForTab(to);
}
