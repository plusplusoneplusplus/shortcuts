/**
 * useAdminDialogRoute — binds the admin overlay dialog to the hash route.
 *
 * `open` is derived from the hash itself (never stored), so `#admin`,
 * `#admin/settings/appearance`, `#admin/database/processes?page=2` and the
 * embedded tool routes all open the dialog, and browser back/forward moves
 * through admin sections without ever closing it.
 *
 * It must not depend on `state.activeTab` alone: the classic `Router` is what
 * syncs the hash into `activeTab`, and the Projects look doesn't mount it. With
 * only `activeTab`, the dialog would never open there, or (after switching look
 * with the dialog open) never close. So this hook also keeps `activeTab` on the
 * routed admin-shell tab, which `AdminPanel` reads to pick its embedded view.
 *
 * Closing restores the last non-admin hash the user was on. See
 * `adminDialogRoute` for the pure rules.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '../contexts/AppContext';
import { parseAdminDatabaseDeepLink, parseAdminSubTab, tabFromHash } from '../layout/dashboardRoutes';
import { isAdminShellHash, resolveAdminCloseHash } from './adminDialogRoute';

export interface AdminDialogRoute {
    open: boolean;
    close: () => void;
}

export function useAdminDialogRoute(): AdminDialogRoute {
    const { state, dispatch } = useApp();
    const [hash, setHash] = useState(() => (typeof window === 'undefined' ? '' : window.location.hash));
    const open = isAdminShellHash(hash);

    // The hash to return to on close. Recorded from `location.hash` rather than
    // from `state.activeTab` so the full deep link (repo, sub-tab, selected
    // chat) is restored, not just the tab.
    const previousHashRef = useRef<string>('');

    useEffect(() => {
        if (typeof window === 'undefined') return;
        const record = () => {
            const current = window.location.hash;
            setHash(current);
            if (!isAdminShellHash(current)) {
                previousHashRef.current = current;
            }
        };
        record();
        window.addEventListener('hashchange', record);
        return () => window.removeEventListener('hashchange', record);
    }, []);

    // Keep `activeTab` on the routed admin-shell tab (`admin`, `skills`, ...).
    // The classic Router already does this; the Projects look has no Router.
    // Read the live hash, not the `hash` state: the Router's own hashchange
    // dispatch can render before our state catches up, and a stale admin hash
    // here would pull `activeTab` back to the tab the user just left.
    useEffect(() => {
        if (typeof window === 'undefined') return;
        const current = window.location.hash;
        if (!isAdminShellHash(current)) return;
        const routed = tabFromHash(current);
        if (routed && state.activeTab !== routed) {
            dispatch({ type: 'SET_ACTIVE_TAB', tab: routed });
        }
    }, [hash, state.activeTab, dispatch]);

    // Keep the Admin sub-tab (and the Database deep link) on the routed one, so
    // Back/Forward and `#admin/<section>` links move the dialog between
    // sections. Same rules as the classic Router's `#admin/...` handling.
    useEffect(() => {
        if (typeof window === 'undefined') return;
        const current = window.location.hash;
        if (tabFromHash(current) !== 'admin') return;
        const subTab = parseAdminSubTab(current) ?? 'settings';
        if (state.activeAdminSubTab !== subTab) {
            dispatch({ type: 'SET_ADMIN_SUB_TAB', tab: subTab });
        }
        if (subTab === 'database') {
            const link = parseAdminDatabaseDeepLink(current);
            if (
                state.adminDbTable !== link.table
                || state.adminDbPage !== link.page
                || state.adminDbSort !== link.sort
                || state.adminDbOrder !== link.order
            ) {
                dispatch({ type: 'SET_ADMIN_DB_DEEP_LINK', ...link });
            }
        }
    }, [hash, state.activeAdminSubTab, state.adminDbTable, state.adminDbPage, state.adminDbSort, state.adminDbOrder, dispatch]);

    const close = useCallback(() => {
        window.location.hash = resolveAdminCloseHash(previousHashRef.current);
    }, []);

    return { open, close };
}
