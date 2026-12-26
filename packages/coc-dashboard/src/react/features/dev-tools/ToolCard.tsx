/**
 * ToolCard — one collapsible card in the Dev Tools panel.
 *
 * The header is a button that toggles expansion; the body mounts only while expanded so a collapsed tool costs
 * nothing. Styling mirrors the dashboard's existing light/dark chrome pairs (see UnifiedRightPanel).
 *
 * Each body is wrapped in an ErrorBoundary with a compact inline fallback, so one tool blowing up degrades to a
 * one-line message in its own card instead of blanking the whole dialog.
 */

import type { ReactNode } from 'react';

import { ErrorBoundary } from '../../ui/ErrorBoundary';
import { errorClass } from './styles';
import { tr } from '../../../i18n';

export interface ToolCardProps {
    id: string;
    name: string;
    description: string;
    expanded: boolean;
    onToggle: () => void;
    children: ReactNode;
}

export function ToolCard({ id, name, description, expanded, onToggle, children }: ToolCardProps) {
    return (
        <section
            className="rounded border border-line dark:border-line-dark bg-white dark:bg-page-dark overflow-hidden"
            data-testid={`dev-tool-card-${id}`}
            data-expanded={expanded ? 'true' : 'false'}
        >
            <button
                type="button"
                className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-black/[0.03] dark:hover:bg-white/[0.05]"
                onClick={onToggle}
                aria-expanded={expanded}
                data-testid={`dev-tool-toggle-${id}`}
            >
                <span
                    className="text-[10px] text-gh-ink-soft dark:text-ink-dark-faint w-3 flex-shrink-0"
                    aria-hidden="true"
                >
                    {expanded ? '▼' : '▶'}
                </span>
                <span className="min-w-0">
                    <span className="block text-sm font-medium text-ink dark:text-ink-dark">{name}</span>
                    <span className="block text-[11px] text-gh-ink-soft dark:text-ink-dark-faint truncate">{description}</span>
                </span>
            </button>
            {expanded && (
                <div
                    className="px-3 pb-3 pt-1 border-t border-line dark:border-line-dark"
                    data-testid={`dev-tool-body-${id}`}
                >
                    <ErrorBoundary
                        fallback={(error) => (
                            <div className={`${errorClass} pt-2`} data-testid={`dev-tool-error-${id}`}>
                                {tr('devTools.thisToolCrashedMessageCollapseAnd', { message: error?.message || tr('devTools.unknownError') })}
                            </div>
                        )}
                    >
                        {children}
                    </ErrorBoundary>
                </div>
            )}
        </section>
    );
}
