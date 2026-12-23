/**
 * ServerUpdateBanner — slim notice above the app shell when the server now
 * serves newer dashboard code than this tab runs. It never reloads by itself.
 */

import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

export interface ServerUpdateBannerProps {
    visible: boolean;
    onReload: () => void;
    onDismiss: () => void;
    inFlowOnMobile?: boolean;
}

export function ServerUpdateBanner({ visible, onReload, onDismiss, inFlowOnMobile = false }: ServerUpdateBannerProps): JSX.Element | null {
    if (!visible) {return null;}
    return (
        <div
            role="status"
            aria-live="polite"
            data-testid="server-update-banner"
            className={`w-full border-[#5b4bdb]/40 bg-[#e8f3fc] px-4 pt-1.5 text-[#1f2328] dark:border-[#8577f5]/40 dark:bg-[#0f2a44] dark:text-[#cccccc] ${
                inFlowOnMobile
                    ? 'relative border-b pb-1.5'
                    : 'fixed inset-x-0 bottom-0 z-[10003] border-t pb-[max(0.375rem,env(safe-area-inset-bottom))] shadow-[0_-2px_8px_rgba(0,0,0,0.08)] md:relative md:border-t-0 md:border-b md:pb-1.5 md:shadow-none'
            }`}
        >
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="text-sm leading-snug">
                    <Tr k="layout.coCWasUpdatedThisTabRuns" tags={{ span: <span className="font-semibold" /> }} /></div>
                <div className="flex shrink-0 items-center gap-2">
                    <button
                        type="button"
                        onClick={onDismiss}
                        data-testid="server-update-dismiss"
                        className="rounded px-2 py-1 text-xs font-medium text-[#5b4bdb] hover:bg-[#5b4bdb]/10 dark:text-[#8577f5] dark:hover:bg-[#8577f5]/10"
                    >
                        {tr('layout.later')}
                    </button>
                    <button
                        type="button"
                        onClick={onReload}
                        data-testid="server-update-reload"
                        className="rounded bg-[#5b4bdb] px-2 py-1 text-xs font-medium text-white hover:bg-[#4a3bcc] dark:bg-[#8577f5] dark:text-[#1e1e1e] dark:hover:bg-[#5aa7ff]"
                    >
                        {tr('layout.reload')}
                    </button>
                </div>
            </div>
        </div>
    );
}
