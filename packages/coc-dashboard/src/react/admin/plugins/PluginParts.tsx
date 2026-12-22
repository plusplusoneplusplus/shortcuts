/** Small pieces the plugin pages and dialogs share. */

import { cn } from '../../ui';
import { tr } from '../../../i18n';

export const FIELD = 'rounded-md border border-[#d0d0d0] bg-white px-2.5 py-1.5 text-[13px] text-[#1e1e1e] dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#cccccc]';
export const MUTED = 'text-[#616161] dark:text-[#a0a0a0]';
export const LINE = 'border-[#e0e0e0] dark:border-[#3c3c3c]';

/** Runs an action, refreshes the page and toasts the outcome; false when it failed. */
export type Run = (action: () => Promise<unknown>, success?: string) => Promise<boolean>;

const TILES = [
    'bg-[#e5e2fb] text-[#4a3bcc] dark:bg-[#2f2780] dark:text-[#cdc7f8]',
    'bg-[#dcf3e4] text-[#1a7f37] dark:bg-[#12381f] dark:text-[#7ee2a0]',
    'bg-[#fdeccf] text-[#8a5300] dark:bg-[#43300e] dark:text-[#f5c97a]',
    'bg-[#fbdfe6] text-[#a8325a] dark:bg-[#451827] dark:text-[#f5a3bb]',
    'bg-[#d9ecfb] text-[#0b62a3] dark:bg-[#12324a] dark:text-[#8ecbf5]',
];

/** A plugin's initial on a color that stays the same for its name. */
export function PluginIcon({ name, large }: { name: string; large?: boolean }) {
    let hash = 0;
    for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    return (
        <span aria-hidden="true" className={cn('flex flex-none items-center justify-center rounded-lg font-semibold uppercase', TILES[hash % TILES.length], large ? 'h-12 w-12 text-xl' : 'h-9 w-9 text-[15px]')}>
            {name.match(/[a-z0-9]/i)?.[0] ?? '?'}
        </span>
    );
}

export function Switch({ checked, onChange, label, 'data-testid': testId }: { checked: boolean; onChange: (on: boolean) => void; label: string; 'data-testid'?: string }) {
    return (
        <button type="button" role="switch" aria-checked={checked} aria-label={label} data-testid={testId} onClick={() => onChange(!checked)}
            className={cn('relative h-5 w-9 flex-none rounded-full transition-colors', checked ? 'bg-[#5b4bdb]' : 'bg-[#b8b8b8] dark:bg-[#555555]')}>
            <span className={cn('absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white transition-transform', checked && 'translate-x-4')} />
        </button>
    );
}

export function ErrorNote({ message, onRetry }: { message: string; onRetry?: () => void }) {
    return (
        <p role="alert" className="m-0 text-[13px] text-[#b42318] dark:text-[#f08080]">
            {message}{onRetry && <> <button type="button" className="underline" onClick={onRetry}>{tr('common.retry')}</button></>}
        </p>
    );
}
