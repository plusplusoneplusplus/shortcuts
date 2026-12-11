/**
 * unifiedDirtyClose — the unsaved-edits half of AC-05's close guard.
 *
 * The terminal guard (`unifiedTerminalClose`) asks before ending a process;
 * this one asks before throwing away a buffer. Both hang off the same
 * `requestClose` seam in `UnifiedRightPanel`, so every close path — the strip's
 * ✕ and a view's own close button — inherits them.
 *
 * Two things this module decides, and one it deliberately does not:
 *
 *  - **Which tabs can lose work.** Only kinds that report dirtiness AND can
 *    write it back qualify. A diff, a terminal, and the two navigators hold
 *    nothing to save, so none of them ever raises the prompt.
 *  - **What the prompt names.** One readable path per tab, with the trusted
 *    absolute-path prefix stripped and the owning repo prepended when the tab
 *    carries one, so a repo-group member's file is tellable from its namesake.
 *  - It does NOT decide what "Save" does. The buffer registers its own save
 *    function with the panel (`PreviewPane`'s `onRegisterSave`), and a write
 *    that fails leaves the tab open and dirty — the panel owns that outcome,
 *    exactly as `ExplorerPanel` does for its own editor tabs.
 */

import { TRUSTED_PATH_PREFIX } from '../explorer/ExactOpen';
import { cocPageKindOf } from './unifiedPanelAddresses';
import type { UnifiedPanelTab, UnifiedTabKind } from './unifiedPanelTabsModel';

/**
 * Kinds whose close can discard unsaved work.
 *
 * The bar for membership is the same for every kind: the view reports dirtiness
 * (`onDirtyChange`) AND hands the panel a way to write the draft back
 * (`onRegisterSave`), so the prompt's Save button always has something behind
 * it. `file` writes through `PreviewPane`'s buffer; `note` and a
 * `coc://canvas` page autosave, so their unsaved window is a pending debounce
 * and their save flushes it (`flushSave` / `saveNow`) and reports whether the
 * write landed.
 * The `coc://git` page reports through its working-tree diff when that diff is
 * edited (the detail `RepoGitTab` portals into the tab) and saves through the
 * same write; `needsDirtyCloseConfirm` checks it by page kind, like canvas,
 * since it is a `browser` tab rather than its own kind.
 *
 * The remaining kinds hold nothing to save: a diff is reconstructed, a terminal
 * is guarded by `unifiedTerminalClose` instead, and Explorer and Notes are
 * navigators.
 */
export const DIRTY_CLOSE_KINDS: ReadonlySet<UnifiedTabKind> =
    new Set<UnifiedTabKind>(['file', 'note']);

/**
 * Whether closing `tab` right now would discard unsaved edits, and therefore
 * has to ask first. A missing or clean tab closes straight through.
 */
export function needsDirtyCloseConfirm(
    tab: Pick<UnifiedPanelTab, 'kind' | 'browserUrl'> | undefined | null,
    isDirty: boolean,
): boolean {
    if (!tab || !isDirty) return false;
    if (DIRTY_CLOSE_KINDS.has(tab.kind)) return true;
    const page = cocPageKindOf(tab.browserUrl);
    return page === 'canvas' || page === 'artifact' || page === 'git';
}

/**
 * What the prompt calls this tab: the resource path without the internal
 * trusted-path marker, prefixed with the owning repo when the tab is attributed
 * to one. Falls back to the label for a descriptor with no usable path.
 * A `coc://canvas`, `coc://artifact` or `coc://git` page uses its label: the Git address has
 * no segment for a working-tree file, so it cannot name the edited file.
 */
export function dirtyCloseLabel(tab: Pick<UnifiedPanelTab, 'resourceId' | 'label' | 'repoLabel' | 'browserUrl'>): string {
    // A canvas, artifact or Git page's resource id is its address key; the prompt uses the title.
    const page = cocPageKindOf(tab.browserUrl);
    if (page === 'canvas' || page === 'artifact' || page === 'git') {
        return tab.repoLabel ? `${tab.repoLabel}: ${tab.label}` : tab.label;
    }
    const raw = tab.resourceId.startsWith(TRUSTED_PATH_PREFIX)
        ? tab.resourceId.slice(TRUSTED_PATH_PREFIX.length)
        : tab.resourceId;
    const path = raw.trim() === '' ? tab.label : raw;
    return tab.repoLabel ? `${tab.repoLabel}: ${path}` : path;
}

/** The error the prompt shows when the write fails and the tab stays open. */
export const DIRTY_CLOSE_SAVE_FAILED =
    'Failed to save. It is still open with unsaved changes.';
