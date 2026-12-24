/** Filter pill row for the PR review command queue: All / Mine / Blocked / Ready. */

import { cn } from '../../ui';
import {
    getQueueFilterDefinitions,
    type QueueFilter,
    type QueueFilterCounts,
} from './pr-derived-data';
import { tr } from '../../../i18n';

interface PrQueueFiltersProps {
    active: QueueFilter;
    counts: QueueFilterCounts;
    onChange: (filter: QueueFilter) => void;
}

export function PrQueueFilters({ active, counts, onChange }: PrQueueFiltersProps) {
    const filters = getQueueFilterDefinitions();
    return (
        <div
            role="toolbar"
            aria-label={tr('pullRequests.queueFilters')}
            className="flex flex-wrap gap-1 border-b border-gray-200 px-2.5 py-1.5 dark:border-gray-700"
            data-testid="pr-queue-filters"
        >
            {filters.map(filter => {
                const isActive = filter.id === active;
                const count = counts[filter.id];
                return (
                    <button
                        key={filter.id}
                        type="button"
                        onClick={() => onChange(filter.id)}
                        aria-pressed={isActive}
                        className={cn(
                            'tap-target inline-flex min-h-[22px] items-center rounded-full border px-[7px] py-px text-xs font-semibold transition-colors',
                            isActive
                                ? 'border-gray-900 bg-gray-900 text-white dark:border-gray-200 dark:bg-gray-100 dark:text-gray-900'
                                : 'border-gray-300 bg-white text-gray-500 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-300 dark:hover:bg-gray-800/60',
                        )}
                        data-testid={`pr-queue-filter-${filter.id}`}
                        data-active={isActive}
                    >
                        {filter.label} {count}
                    </button>
                );
            })}
        </div>
    );
}
