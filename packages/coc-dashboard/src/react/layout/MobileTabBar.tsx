/**
 * MobileTabBar — replaces the horizontal top tab strip on mobile.
 * Renders in normal document flow (not fixed) with pinned tabs
 * + a "···" More button. Tapping More opens a BottomSheet listing the remaining tabs.
 */

import { useState } from 'react';
import type { ReactNode } from 'react';
import { BottomSheet } from '../ui/BottomSheet';
import { cn } from '../ui';
import type { RepoSubTab } from '../types/dashboard';
import { tr } from '../../i18n';

const DEFAULT_PINNED: RepoSubTab[] = ['chats', 'schedules'];
const CLASSIC_PINNED: RepoSubTab[] = ['activity', 'git'];

export interface MobileTabBarAction {
    label: string;
    icon?: string;
    onClick: () => void;
}

export interface MobileTabBarProps {
    activeTab: RepoSubTab;
    onTabChange: (tab: RepoSubTab) => void;
    tabs: { key: RepoSubTab; label: string }[];
    pinnedTabs?: RepoSubTab[];
    activityCount?: number;
    gitPendingCount?: number;
    actions?: MobileTabBarAction[];
    /** Optional leading slot rendered to the left of the tab buttons with a divider separator. */
    leadingSlot?: ReactNode;
}

export function MobileTabBar({
    activeTab,
    onTabChange,
    tabs,
    pinnedTabs = DEFAULT_PINNED,
    activityCount = 0,
    gitPendingCount = 0,
    actions = [],
    leadingSlot,
}: MobileTabBarProps){
    const [moreOpen, setMoreOpen] = useState(false);

    const pinnedTabItems = tabs.filter(t => pinnedTabs.includes(t.key));
    const moreTabItems = tabs.filter(t => !pinnedTabs.includes(t.key));
    const isMoreActive = moreTabItems.some(t => t.key === activeTab);

    const getBadgeCount = (key: RepoSubTab): number => {
        if (key === 'chats' || key === 'activity') return activityCount;
        if (key === 'git') return gitPendingCount;
        return 0;
    };

    const handleTabChange = (tab: RepoSubTab) => {
        setMoreOpen(false);
        onTabChange(tab);
    };

    return (
        <>
            <nav
                className="h-10 flex items-stretch border-b border-line dark:border-line-dark bg-panel dark:bg-panel-dark"
                aria-label={tr('layout.repoTabNavigation')}
                data-testid="mobile-tab-bar"
            >
                {leadingSlot && (
                    <>
                        <div className="flex-shrink-0 flex items-center px-2 max-w-[88px] min-w-0 overflow-hidden">
                            {leadingSlot}
                        </div>
                        <div className="w-px self-stretch bg-line dark:bg-[#474749] my-1.5 flex-shrink-0" />
                    </>
                )}
                {pinnedTabItems.map(t => {
                    const active = activeTab === t.key;
                    const badgeCount = getBadgeCount(t.key);
                    return (
                        <button
                            key={t.key}
                            data-tab={t.key}
                            aria-current={active ? 'page' : undefined}
                            className={cn(
                                'flex-1 flex flex-col items-center justify-center gap-0.5',
                                active ? 'text-accent bg-accent/10 dark:bg-accent/15 rounded-lg' : 'text-ink-soft dark:text-ink-dark-faint'
                            )}
                            onClick={() => handleTabChange(t.key)}
                        >
                            <span className="text-[10px] font-medium relative inline-flex items-center gap-0.5">
                                {t.label}
                                {badgeCount > 0 && (
                                    <span
                                        className="text-[9px] bg-accent text-white px-1 py-px rounded-full leading-none"
                                        data-testid={`mobile-tab-badge-${t.key}`}
                                    >
                                        {badgeCount}
                                    </span>
                                )}
                            </span>
                        </button>
                    );
                })}
                {moreTabItems.length > 0 && (
                    <button
                        data-tab="more"
                        aria-expanded={moreOpen}
                        className={cn(
                            'flex-1 flex flex-col items-center justify-center gap-0.5',
                            isMoreActive ? 'text-accent bg-accent/10 dark:bg-accent/15 rounded-lg' : 'text-ink-soft dark:text-ink-dark-faint'
                        )}
                        onClick={() => setMoreOpen(true)}
                        data-testid="mobile-tab-more-btn"
                    >
                        <span className="text-[10px] font-medium">···</span>
                    </button>
                )}
            </nav>

            <BottomSheet isOpen={moreOpen} onClose={() => setMoreOpen(false)} title={tr('common.more')}>
                <div data-testid="mobile-tab-more-sheet">
                    {actions.length > 0 && (
                        <>
                            {actions.map((action, i) => (
                                <button
                                    key={i}
                                    className="w-full text-left px-4 min-h-[44px] flex items-center text-sm text-ink dark:text-ink-dark hover:bg-accent/10"
                                    onClick={() => { setMoreOpen(false); action.onClick(); }}
                                    data-testid={`mobile-tab-action-${i}`}
                                >
                                    {action.icon && <span className="mr-2">{action.icon}</span>}
                                    {action.label}
                                </button>
                            ))}
                            <div className="h-px bg-line dark:bg-line-dark mx-4 my-1" />
                        </>
                    )}
                    {moreTabItems.map(t => {
                        const active = activeTab === t.key;
                        return (
                            <button
                                key={t.key}
                                data-tab={t.key}
                                className={cn(
                                    'w-full text-left px-4 py-2 text-sm min-h-[44px] flex items-center',
                                    active
                                        ? 'text-accent font-medium'
                                        : 'text-ink dark:text-ink-dark hover:bg-accent/10'
                                )}
                                onClick={() => handleTabChange(t.key)}
                                data-testid={`mobile-tab-more-item-${t.key}`}
                            >
                                {t.label}
                            </button>
                        );
                    })}
                </div>
            </BottomSheet>
        </>
    );
}
