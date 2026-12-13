/** Shared by existing Search controls and the app-wide palette host. */
export const OPEN_QUICK_SWITCHER_EVENT = 'coc:open-quick-switcher';

export function openQuickSwitcher(): void {
    window.dispatchEvent(new Event(OPEN_QUICK_SWITCHER_EVENT));
}
