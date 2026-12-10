/**
 * Hooks split out of UnifiedRightPanel: per-tab status, the "+" menu's
 * dismissal, and the live feature flags. The panel's own suites cover them
 * in place; these pin the contracts the panel relies on.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
    useTabBlameState,
    useTabDirtyAndErrorState,
    useTabReloadControls,
} from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/usePanelTabStatus';
import { useDismissableMenu } from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/useDismissableMenu';
import { usePanelFeatureFlags } from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/usePanelFeatureFlags';
import { DASHBOARD_CONFIG_UPDATED_EVENT } from '../../../../src/server/spa/client/react/utils/config';

afterEach(() => {
    delete (window as { __DASHBOARD_CONFIG__?: unknown }).__DASHBOARD_CONFIG__;
});

describe('useTabDirtyAndErrorState', () => {
    it('tracks dirty ids and promotes a tab when it becomes dirty', () => {
        const promote = vi.fn();
        const { result } = renderHook(() => useTabDirtyAndErrorState(promote));
        act(() => result.current.handleDirtyChange('a', true));
        expect([...result.current.dirtyIds]).toEqual(['a']);
        expect(result.current.dirtyIdsRef.current.has('a')).toBe(true);
        expect(promote).toHaveBeenCalledWith('a');

        act(() => result.current.handleDirtyChange('a', false));
        expect(result.current.dirtyIds.size).toBe(0);
        expect(promote).toHaveBeenCalledTimes(1);
    });

    it('keeps the same set when a report changes nothing', () => {
        const { result } = renderHook(() => useTabDirtyAndErrorState(() => {}));
        act(() => result.current.handleErrorChange('a', true));
        const before = result.current.errorIds;
        act(() => result.current.handleErrorChange('a', true));
        expect(result.current.errorIds).toBe(before);
    });
});

describe('useTabReloadControls', () => {
    it('registers and unregisters a tab control', () => {
        const { result } = renderHook(() => useTabReloadControls());
        const control = { reload: vi.fn(), busy: false } as never;
        act(() => result.current.handleReloadControl('a', control));
        expect(result.current.reloadControls.a).toBe(control);
        act(() => result.current.handleReloadControl('a', null));
        expect('a' in result.current.reloadControls).toBe(false);
        const before = result.current.reloadControls;
        act(() => result.current.handleReloadControl('missing', null));
        expect(result.current.reloadControls).toBe(before);
    });
});

describe('useTabBlameState', () => {
    it('toggles blame per tab and forgets closed tabs', () => {
        let tabs = [{ id: 'a' }, { id: 'b' }];
        const { result, rerender } = renderHook(() => useTabBlameState(tabs));
        act(() => result.current.handleBlameSupport('a', true));
        expect(result.current.blameSupportedIds.has('a')).toBe(true);
        act(() => result.current.toggleBlame('a'));
        act(() => result.current.toggleBlame('b'));
        expect([...result.current.blameShownIds].sort()).toEqual(['a', 'b']);
        act(() => result.current.toggleBlame('b'));
        expect([...result.current.blameShownIds]).toEqual(['a']);

        tabs = [{ id: 'b' }];
        rerender();
        expect(result.current.blameShownIds.size).toBe(0);
    });
});

describe('useDismissableMenu', () => {
    it('closes on Escape and returns focus to the trigger', () => {
        const trigger = document.createElement('button');
        document.body.appendChild(trigger);
        const { result } = renderHook(() => useDismissableMenu());
        result.current.menuTriggerRef.current = trigger;
        act(() => result.current.setMenuOpen(true));
        act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
        expect(result.current.menuOpen).toBe(false);
        expect(document.activeElement).toBe(trigger);
        trigger.remove();
    });

    it('closes on a mousedown outside the menu but not inside it', () => {
        const menu = document.createElement('div');
        const inside = document.createElement('span');
        menu.appendChild(inside);
        document.body.appendChild(menu);
        const { result } = renderHook(() => useDismissableMenu());
        result.current.menuRef.current = menu;
        act(() => result.current.setMenuOpen(true));
        act(() => { inside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
        expect(result.current.menuOpen).toBe(true);
        act(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
        expect(result.current.menuOpen).toBe(false);
        menu.remove();
    });
});

describe('usePanelFeatureFlags', () => {
    it('re-reads flags when the dashboard config changes, keeping identity otherwise', () => {
        const { result } = renderHook(() => usePanelFeatureFlags());
        const before = result.current;
        act(() => { window.dispatchEvent(new Event(DASHBOARD_CONFIG_UPDATED_EVENT)); });
        expect(result.current).toBe(before);
        expect(Object.keys(result.current).sort()).toEqual([
            'browserFavoritesEnabled', 'browserTabShortcutsEnabled', 'chatScopedBrowserTabs', 'fileBlameEnabled',
            'fileHistoryEnabled', 'groupsEnabled', 'reorderEnabled', 'splitEnabled',
        ]);
    });
});
