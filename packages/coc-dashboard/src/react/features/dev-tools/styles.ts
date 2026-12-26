/**
 * The Tailwind light/dark class pairs shared by every Dev Tools card, kept in one place so the cards stay visually
 * consistent with the rest of the dashboard (same palette as the workspace dock and admin surfaces).
 */

export const inputClass =
    'h-8 px-2 rounded border border-gh-line dark:border-line-dark bg-white dark:bg-page-dark text-sm text-ink dark:text-ink-dark placeholder:text-ink-faint focus:outline-none focus:border-accent';

export const textareaClass =
    'w-full min-h-[72px] px-2 py-1 rounded border border-gh-line dark:border-line-dark bg-white dark:bg-page-dark text-xs font-mono text-ink dark:text-ink-dark placeholder:text-ink-faint focus:outline-none focus:border-accent';

export const readoutClass =
    'flex-1 min-w-0 px-2 py-1 rounded bg-gh-panel dark:bg-panel-dark text-xs font-mono text-ink dark:text-ink-dark break-all whitespace-pre-wrap';

export const labelClass = 'flex items-center gap-1 text-[11px] text-gh-ink-soft dark:text-ink-dark-faint';

export const mutedClass = 'text-[11px] text-gh-ink-soft dark:text-ink-dark-faint';

export const errorClass = 'text-xs text-gh-danger dark:text-[#f85149]';

export const cardBodyClass = 'flex flex-col gap-3 pt-2';
