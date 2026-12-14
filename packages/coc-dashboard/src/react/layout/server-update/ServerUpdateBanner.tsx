/**
 * ServerUpdateBanner — slim notice above the app shell when the server now
 * serves newer dashboard code than this tab runs. It never reloads by itself.
 */

export interface ServerUpdateBannerProps {
    visible: boolean;
    onReload: () => void;
    onDismiss: () => void;
}

export function ServerUpdateBanner({ visible, onReload, onDismiss }: ServerUpdateBannerProps): JSX.Element | null {
    if (!visible) {return null;}
    return (
        <div
            role="status"
            aria-live="polite"
            data-testid="server-update-banner"
            // Phones: pinned to the bottom, because the mobile nav bars are fixed
            // at the top and would cover an in-flow notice. md+: top of the shell.
            className="fixed inset-x-0 bottom-0 z-[8100] w-full border-t border-[#0078d4]/40 bg-[#e8f3fc] px-4 pt-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))] text-[#1f2328] shadow-[0_-2px_8px_rgba(0,0,0,0.08)] dark:border-[#3794ff]/40 dark:bg-[#0f2a44] dark:text-[#cccccc] md:static md:z-auto md:border-t-0 md:border-b md:pb-1.5 md:shadow-none"
        >
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="text-sm leading-snug">
                    <span className="font-semibold">CoC was updated.</span>{' '}
                    This tab runs the older version, so some parts may not load. Reload to update; unsent chat drafts are kept.
                </div>
                <div className="flex shrink-0 items-center gap-2">
                    <button
                        type="button"
                        onClick={onDismiss}
                        data-testid="server-update-dismiss"
                        className="rounded px-2 py-1 text-xs font-medium text-[#0078d4] hover:bg-[#0078d4]/10 dark:text-[#3794ff] dark:hover:bg-[#3794ff]/10"
                    >
                        Later
                    </button>
                    <button
                        type="button"
                        onClick={onReload}
                        data-testid="server-update-reload"
                        className="rounded bg-[#0078d4] px-2 py-1 text-xs font-medium text-white hover:bg-[#106ebe] dark:bg-[#3794ff] dark:text-[#1e1e1e] dark:hover:bg-[#5aa7ff]"
                    >
                        Reload
                    </button>
                </div>
            </div>
        </div>
    );
}
