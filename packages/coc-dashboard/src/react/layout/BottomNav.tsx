/** BottomNav — mobile top navigation bar (positioned below the TopBar). Renders only on viewports < 768px (mobile). */

import { useCallback } from 'react';
import { useApp } from '../contexts/AppContext';
import { useBreakpoint } from '../hooks/ui/useBreakpoint';
import type { DashboardTab } from '../types/dashboard';
import { NAV_ITEMS } from './navDestinations';
import { tr } from '../../i18n';

// ── Contextual repo nav items (removed — handled by MobileTabBar in RepoDetail) ──

// ── Component ──────────────────────────────────────────────────────────

export function BottomNav() {
    const { state, dispatch } = useApp();
    const { isMobile } = useBreakpoint();
    const { selectedRepoId } = state;

    // Nav is only visible on mobile when no repo is selected (MobileTabBar handles repo-level nav) and off the repos
    // tab, where `MobileScopeBar` takes the row: there the scope, not the admin destinations, is the primary axis.
    const isNavVisible = isMobile && !selectedRepoId && state.activeTab !== 'repos';

    const switchTab = useCallback((tab: DashboardTab) => {
        dispatch({ type: 'SET_ACTIVE_TAB', tab });
        location.hash = '#' + tab;
    }, [dispatch]);

    if (!isNavVisible) return null;

    return (
        <nav
            className="shrink-0 h-12 flex items-center overflow-x-auto border-b border-line dark:border-line-dark bg-panel dark:bg-panel-dark"
            aria-label={tr('layout.mobileNavigation')}
            data-testid="bottom-nav"
        >
            {NAV_ITEMS.map(({ tab, label, icon }) => {
                const active = state.activeTab === tab;
                return (
                    <button
                        key={tab}
                        className={`flex-1 min-w-[3.5rem] h-full flex flex-col items-center justify-center gap-0.5 ${active ? 'text-accent bg-accent/10 dark:bg-accent/15 rounded-lg' : 'text-ink-soft dark:text-ink-dark-faint'}`}
                        data-tab={tab}
                        aria-current={active ? 'page' : undefined}
                        onClick={() => switchTab(tab)}
                    >
                        {icon(active)}
                        <span className="text-[10px] font-medium">{label}</span>
                    </button>
                );
            })}
        </nav>
    );
}
