/**
 * SearchFilters — the Search view's `…` section: files to include, files to exclude, and the "use ignore files" gear.
 *
 * The two boxes appear only when the `…` button is expanded. Because a collapsed section can still be filtering the
 * results, the button carries a dot whenever any filter is off its default — the one thing that keeps a filtered
 * search from looking like an unfiltered one.
 *
 * The button is exported on its own as `SearchFiltersToggle` so the query box can keep it beside the search mode
 * toggles.
 */

import { cn } from '../../../ui/cn';
import type { ContentSearchFilters } from './types';
import { tr } from '../../../../i18n';

export interface SearchFiltersToggleProps {
    expanded: boolean;
    onToggleExpanded: () => void;
    /** True when a filter is off its default, which the button marks with a dot. */
    active: boolean;
    /** Prefix for every `data-testid`, matching the SearchBar's convention. */
    testIdPrefix?: string;
}

/** The `…` button on its own, for the query box's toggle row. */
export function SearchFiltersToggle({
    expanded,
    onToggleExpanded,
    active,
    testIdPrefix = 'content-search',
}: SearchFiltersToggleProps) {
    return (
        <button
            type="button"
            onClick={onToggleExpanded}
            title={expanded ? tr('repoDetail.hideSearchDetails') : tr('repoDetail.toggleSearchDetails')}
            aria-label={tr('repoDetail.toggleSearchDetails')}
            aria-expanded={expanded}
            className={cn(
                'relative px-1.5 leading-none text-sm bg-transparent border-none cursor-pointer',
                expanded ? 'text-ink dark:text-ink-dark' : 'text-ink-faint',
            )}
            data-testid={`${testIdPrefix}-filters-toggle`}
        >
            …
            {active && (
                <span
                    className="absolute top-0 right-0 w-1.5 h-1.5 rounded-full bg-accent"
                    data-testid={`${testIdPrefix}-filters-dot`}
                />
            )}
        </button>
    );
}

export interface SearchFiltersProps {
    filters: ContentSearchFilters;
    onChange: (next: ContentSearchFilters) => void;
    expanded: boolean;
    /** Prefix for every `data-testid`, matching the SearchBar's convention. */
    testIdPrefix?: string;
}

const FIELD_CLASS = cn(
    'w-full px-2 py-1 text-xs rounded border border-line bg-white',
    'dark:border-line-dark dark:bg-line-dark dark:text-ink-dark',
    'focus:outline-none focus:border-accent',
);

const LABEL_CLASS = 'block text-[11px] text-ink-faint mb-0.5';

export function SearchFilters({
    filters,
    onChange,
    expanded,
    testIdPrefix = 'content-search',
}: SearchFiltersProps) {
    return (
        <div data-testid={`${testIdPrefix}-filters`}>
            {expanded && (
                <div className="px-2 pb-2 flex flex-col gap-1.5" data-testid={`${testIdPrefix}-filters-fields`}>
                    <div>
                        <label className={LABEL_CLASS} htmlFor={`${testIdPrefix}-include`}>
                            {tr('repoDetail.filesToInclude2')}
                        </label>
                        <input
                            id={`${testIdPrefix}-include`}
                            type="text"
                            value={filters.include}
                            onChange={e => onChange({ ...filters, include: e.target.value })}
                            placeholder={tr('repoDetail.eGTsSrc')}
                            className={FIELD_CLASS}
                            data-testid={`${testIdPrefix}-include`}
                        />
                    </div>
                    <div>
                        <label className={LABEL_CLASS} htmlFor={`${testIdPrefix}-exclude`}>
                            {tr('repoDetail.filesToExclude2')}
                        </label>
                        <div className="relative flex items-center">
                            <input
                                id={`${testIdPrefix}-exclude`}
                                type="text"
                                value={filters.exclude}
                                onChange={e => onChange({ ...filters, exclude: e.target.value })}
                                placeholder={tr('repoDetail.eGDist')}
                                className={cn(FIELD_CLASS, 'pr-7')}
                                data-testid={`${testIdPrefix}-exclude`}
                            />
                            <button
                                type="button"
                                onClick={() => onChange({ ...filters, useIgnoreFiles: !filters.useIgnoreFiles })}
                                title={tr('repoDetail.useExcludeSettingsAndIgnoreFiles')}
                                aria-label={tr('repoDetail.useExcludeSettingsAndIgnoreFiles')}
                                aria-pressed={filters.useIgnoreFiles}
                                className={cn(
                                    'absolute right-1 px-1 py-0.5 rounded text-[11px] leading-none border cursor-pointer transition-colors',
                                    filters.useIgnoreFiles
                                        ? 'bg-accent text-white border-accent'
                                        : 'bg-transparent text-ink-faint border-transparent hover:text-ink dark:hover:text-ink-dark',
                                )}
                                data-testid={`${testIdPrefix}-ignore-toggle`}
                            >
                                ⚙
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
