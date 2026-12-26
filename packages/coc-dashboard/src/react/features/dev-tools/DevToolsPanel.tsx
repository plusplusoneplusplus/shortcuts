/**
 * DevToolsPanel — one scrollable page of collapsible tool cards with a filter box at the top.
 *
 * State (filter text, which cards are expanded) is in-memory only: it lives as long as the dialog is mounted and
 * resets when the dialog is reopened.
 */

import { useMemo, useState } from 'react';
import { DEV_TOOLS, DEFAULT_EXPANDED_TOOL_ID } from './registry';
import { filterTools } from './logic/filterTools';
import { ToolCard } from './ToolCard';
import { tr } from '../../../i18n';

export function DevToolsPanel() {
    const [query, setQuery] = useState('');
    const [expanded, setExpanded] = useState<Record<string, boolean>>(
        () => (DEFAULT_EXPANDED_TOOL_ID ? { [DEFAULT_EXPANDED_TOOL_ID]: true } : {}),
    );

    const visible = useMemo(() => filterTools(DEV_TOOLS, query), [query]);

    const toggle = (id: string) => {
        setExpanded(prev => ({ ...prev, [id]: !prev[id] }));
    };

    return (
        <div className="flex flex-col gap-3" data-testid="dev-tools-panel">
            <input
                type="text"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder={tr('devTools.filterTools')}
                aria-label={tr('devTools.filterTools2')}
                data-testid="dev-tools-filter"
                className="w-full h-8 px-2 rounded border border-gh-line dark:border-line-dark bg-white dark:bg-page-dark text-sm text-ink dark:text-ink-dark placeholder:text-ink-faint focus:outline-none focus:border-accent"
            />
            {visible.length === 0 ? (
                <p className="text-xs text-gh-ink-soft dark:text-ink-dark-faint" data-testid="dev-tools-empty">
                    {tr('devTools.noToolsMatch')}
                </p>
            ) : (
                <div className="flex flex-col gap-2">
                    {visible.map(tool => {
                        const Body = tool.component;
                        return (
                            <ToolCard
                                key={tool.id}
                                id={tool.id}
                                name={tool.name}
                                description={tool.description}
                                expanded={!!expanded[tool.id]}
                                onToggle={() => toggle(tool.id)}
                            >
                                <Body />
                            </ToolCard>
                        );
                    })}
                </div>
            )}
        </div>
    );
}
