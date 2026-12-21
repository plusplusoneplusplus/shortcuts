/**
 * When periodic list refreshes should skip a tick: the page is hidden, or an
 * overlay that covers the whole view (the Admin dialog) is open. The views
 * behind Admin stay mounted, so without this they keep re-reading chat lists,
 * sandbox threads and the like that nobody can see.
 */
import { isAdminShellHash } from '../admin/adminDialogRoute';

export function pageHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

export function backgroundRefreshPaused(): boolean {
    if (pageHidden()) return true;
    return typeof window !== 'undefined' && isAdminShellHash(window.location.hash);
}
