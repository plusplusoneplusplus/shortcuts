/**
 * TitleBarNav — the Projects shell's title bar controls, like the Claude desktop app: a button that collapses or
 * expands the left sidebar, then Back and Forward through the in-app history (the `#...` routes).
 *
 * Back and Forward use the browser history, so they work in a plain browser too. Where the Navigation API exists
 * (Electron/Chromium) they are disabled when there is nowhere to go; elsewhere they stay enabled.
 */

import { useEffect, useState } from 'react';
import { cn } from '../../ui';
import { tr } from '../../../i18n';

export const SIDEBAR_COLLAPSED_KEY = 'coc-projects-shell-sidebar-collapsed';

export function readSidebarCollapsed(): boolean {
    try { return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'; } catch { return false; }
}

export function writeSidebarCollapsed(collapsed: boolean): void {
    try { window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0'); } catch { /* private mode */ }
}

interface NavigationLike {
    canGoBack?: boolean;
    canGoForward?: boolean;
    addEventListener?: (type: string, fn: () => void) => void;
    removeEventListener?: (type: string, fn: () => void) => void;
}

function navigationApi(): NavigationLike | null {
    const nav = (window as { navigation?: NavigationLike }).navigation;
    return nav && typeof nav.canGoBack === 'boolean' ? nav : null;
}

/** Whether Back / Forward have somewhere to go; both true when the browser can't tell. */
export function useHistoryAvailability(): { canGoBack: boolean; canGoForward: boolean } {
    const read = () => {
        const nav = navigationApi();
        return { canGoBack: nav?.canGoBack ?? true, canGoForward: nav?.canGoForward ?? true };
    };
    const [state, setState] = useState(read);
    useEffect(() => {
        const update = () => setState(prev => {
            const next = read();
            return prev.canGoBack === next.canGoBack && prev.canGoForward === next.canGoForward ? prev : next;
        });
        const nav = navigationApi();
        nav?.addEventListener?.('currententrychange', update);
        window.addEventListener('hashchange', update);
        window.addEventListener('popstate', update);
        return () => {
            nav?.removeEventListener?.('currententrychange', update);
            window.removeEventListener('hashchange', update);
            window.removeEventListener('popstate', update);
        };
    }, []);
    return state;
}

const BUTTON = 'flex h-7 w-7 flex-none items-center justify-center rounded-md text-[#616161] hover:bg-[#e4e4e4] hover:text-[#1e1e1e] disabled:pointer-events-none disabled:opacity-40 dark:text-[#a0a0a0] dark:hover:bg-[#2a2d2e] dark:hover:text-[#e0e0e0]';

function Glyph({ name }: { name: 'sidebar' | 'back' | 'forward' }) {
    return (
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            {name === 'sidebar' && <><rect x="2" y="3" width="12" height="10" rx="2" /><path d="M6 3v10" /></>}
            {name === 'back' && <path d="M10 3.5 5.5 8l4.5 4.5" />}
            {name === 'forward' && <path d="M6 3.5 10.5 8 6 12.5" />}
        </svg>
    );
}

export function TitleBarNav({ collapsed, onToggleSidebar, className }: {
    collapsed: boolean;
    onToggleSidebar: () => void;
    className?: string;
}) {
    const { canGoBack, canGoForward } = useHistoryAvailability();
    return (
        <div className={cn('flex flex-none items-center gap-0.5', className)} data-testid="projects-titlebar-nav">
            <button type="button" className={BUTTON} onClick={onToggleSidebar} data-testid="projects-sidebar-toggle"
                aria-label={collapsed ? tr('projects.showSidebar') : tr('projects.hideSidebar')} aria-expanded={!collapsed}
                title={collapsed ? tr('projects.showSidebar') : tr('projects.hideSidebar')}>
                <Glyph name="sidebar" />
            </button>
            <button type="button" className={BUTTON} onClick={() => window.history.back()} disabled={!canGoBack}
                data-testid="projects-nav-back" aria-label={tr('common.back')} title={tr('common.back')}>
                <Glyph name="back" />
            </button>
            <button type="button" className={BUTTON} onClick={() => window.history.forward()} disabled={!canGoForward}
                data-testid="projects-nav-forward" aria-label={tr('projects.forward')} title={tr('projects.forward')}>
                <Glyph name="forward" />
            </button>
        </div>
    );
}
