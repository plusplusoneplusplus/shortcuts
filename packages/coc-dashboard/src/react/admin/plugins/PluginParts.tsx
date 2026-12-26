/** Small pieces the plugin pages and dialogs share. */

import { cn } from '../../ui';
import { tr } from '../../../i18n';

export const FIELD = 'rounded-md border border-line-strong bg-white px-2.5 py-1.5 text-[13px] text-ink dark:border-line-dark dark:bg-page-dark dark:text-ink-dark';
export const MUTED = 'text-ink-soft dark:text-ink-dark-soft';
export const LINE = 'border-line dark:border-line-dark';

/** Runs an action, refreshes the page and toasts the outcome; false when it failed. */
export type Run = (action: () => Promise<unknown>, success?: string) => Promise<boolean>;

const TILES = [
    'bg-[#e5e2fb] text-accent-strong dark:bg-[#2f2780] dark:text-[#cdc7f8]',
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
            className={cn('relative h-5 w-9 flex-none rounded-full transition-colors', checked ? 'bg-accent' : 'bg-[#b8b8b8] dark:bg-[#555555]')}>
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
