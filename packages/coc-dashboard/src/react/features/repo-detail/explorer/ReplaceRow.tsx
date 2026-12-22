/**
 * ReplaceRow — the Search view's replace surface (goal §2.2), shaped like VS Code's: a chevron spanning both rows on
 * the left, the query box on the top row, and the replace field revealed underneath it.
 *
 * It takes the query row as `children` rather than sitting beside it, because the chevron is one control for *both*
 * rows — pinning it next to the query box and rendering the replace field somewhere else would need the two to agree
 * on an indent they cannot see.
 *
 * The chevron is drawn *into* the gutter both fields leave for it rather than in a flex column of its own: a column
 * would indent the whole search surface by its own width, which a 250px sidebar cannot spare.
 */

import type { ReactNode } from 'react';
import { cn } from '../../../ui/cn';
import type { ContentSearchReplaceState } from './types';
import { tr } from '../../../../i18n';

export interface ReplaceRowProps {
    /** The query row — rendered on the top line, beside the chevron. */
    children: ReactNode;
    replace: ContentSearchReplaceState;
    onChange: (next: ContentSearchReplaceState) => void;
    expanded: boolean;
    onToggleExpanded: () => void;
    /**
     * Set when replacing is impossible for the current query — a multi-line query, which the endpoint rejects
     * outright. The field stays visible but inert, with this as the explanation, so the reason is never a mystery.
     */
    disabledReason?: string;
    /** Prefix for every `data-testid`, matching the SearchBar's convention. */
    testIdPrefix?: string;
}

const FIELD_CLASS = cn(
    'w-full pl-6 pr-7 py-2.5 lg:py-1.5 text-base lg:text-sm rounded border border-[#e0e0e0] bg-white',
    'dark:border-[#3c3c3c] dark:bg-[#3c3c3c] dark:text-[#cccccc]',
    'focus:outline-none focus:border-[#5b4bdb]',
    'disabled:opacity-60 disabled:cursor-not-allowed',
);

export function ReplaceRow({
    children,
    replace,
    onChange,
    expanded,
    onToggleExpanded,
    disabledReason,
    testIdPrefix = 'content-search',
}: ReplaceRowProps) {
    const disabled = disabledReason !== undefined;

    return (
        <div className="relative" data-testid={`${testIdPrefix}-replace-row`}>
            <button
                type="button"
                onClick={onToggleExpanded}
                title={expanded ? tr('repoDetail.hideReplace') : tr('repoDetail.toggleReplace')}
                aria-label={tr('repoDetail.toggleReplace')}
                aria-expanded={expanded}
                className={cn(
                    'absolute left-2.5 top-[13px] lg:top-[9px] z-10 leading-none text-[10px]',
                    'bg-transparent border-none p-0 cursor-pointer text-[#848484]',
                    'hover:text-[#1e1e1e] dark:hover:text-[#cccccc]',
                )}
                data-testid={`${testIdPrefix}-replace-toggle`}
            >
                {expanded ? '▾' : '▸'}
            </button>
            <div className="min-w-0">
                {children}
                {expanded && (
                    <div className="px-2 pb-1" data-testid={`${testIdPrefix}-replace-fields`}>
                        <div className="relative flex items-center">
                            <input
                                type="text"
                                value={replace.replacement}
                                onChange={e => onChange({ ...replace, replacement: e.target.value })}
                                placeholder={tr('repoDetail.replace')}
                                aria-label={tr('repoDetail.replace')}
                                disabled={disabled}
                                className={FIELD_CLASS}
                                data-testid={`${testIdPrefix}-replace-input`}
                            />
                            <button
                                type="button"
                                onClick={() => onChange({ ...replace, preserveCase: !replace.preserveCase })}
                                title={tr('repoDetail.preserveCase')}
                                aria-label={tr('repoDetail.preserveCase')}
                                aria-pressed={replace.preserveCase}
                                disabled={disabled}
                                className={cn(
                                    'absolute right-1 px-1 py-0.5 rounded text-[11px] leading-none font-mono border cursor-pointer transition-colors',
                                    'disabled:opacity-60 disabled:cursor-not-allowed',
                                    replace.preserveCase
                                        ? 'bg-[#5b4bdb] text-white border-[#5b4bdb]'
                                        : 'bg-transparent text-[#848484] border-transparent hover:text-[#1e1e1e] dark:hover:text-[#cccccc]',
                                )}
                                data-testid={`${testIdPrefix}-preserve-case`}
                            >
                                {tr('repoDetail.ab2')}
                            </button>
                        </div>
                        {disabledReason && (
                            <p
                                className="mt-0.5 text-[11px] text-[#848484]"
                                data-testid={`${testIdPrefix}-replace-disabled`}
                            >
                                {disabledReason}
                            </p>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}
