/**
 * VirtualWorkspaceInlineHeader — the in-body single-row header for a virtual workspace (My Work / My Life), rendered
 * by the view itself in the classic shell and on mobile (where the remote-first TopBar header does not apply). Same
 * identity + sub-tabs + action buttons as `VirtualWorkspaceShellHeader`, in the flat full-width row style the views
 * have always used.
 *
 * The row stays a single row at every width: the tab strip scrolls horizontally (scrollbar hidden) instead of
 * squeezing, and on mobile the labelled action buttons collapse into a `⋯` menu so the header never overflows a 375px
 * viewport.
 */
import { cn } from '../../ui';
import { useBreakpoint } from '../../hooks/ui/useBreakpoint';
import { useVirtualWorkspaceHeader } from './useVirtualWorkspaceHeader';
import { VirtualWorkspaceHeaderActionsMenu } from './VirtualWorkspaceHeaderActionsMenu';
import type { VirtualWorkspaceHeaderConfig } from './virtualWorkspaceHeader';

export interface VirtualWorkspaceInlineHeaderProps {
    config: VirtualWorkspaceHeaderConfig;
}

export function VirtualWorkspaceInlineHeader({ config }: VirtualWorkspaceInlineHeaderProps) {
    const { visibleTabs, activeTab, switchTab, statusMsg, isActionRunning, runAction } = useVirtualWorkspaceHeader(config);
    const { isMobile } = useBreakpoint();
    const prefix = config.testIdPrefix;

    return (
        <div
            className="flex items-center min-w-0 px-3 border-b border-line dark:border-line-dark bg-[#f8f8f8] dark:bg-raised-dark flex-shrink-0"
            data-testid={`${prefix}-header`}
        >
            <span className="text-sm font-semibold text-[#333] dark:text-ink-dark mr-2 flex-shrink-0">
                {config.icon} {config.label}
            </span>
            {/* Tab strip — scrolls horizontally rather than squeezing the row. */}
            <div
                className="flex items-center flex-1 min-w-0 overflow-x-auto scrollbar-hide"
                data-testid={`${prefix}-header-tabs`}
            >
                {visibleTabs.map(t => (
                    <button
                        key={t.key}
                        data-subtab={t.key}
                        title={t.shortcut}
                        className={cn(
                            'touch-target text-xs font-medium transition-colors relative whitespace-nowrap shrink-0 px-3 py-2',
                            activeTab === t.key
                                ? 'text-accent dark:text-accent-dark'
                                : 'text-ink-soft dark:text-ink-dark-faint hover:text-ink dark:hover:text-ink-dark',
                        )}
                        onClick={() => switchTab(t.key)}
                        data-testid={`${prefix}-tab-${t.key}`}
                    >
                        {t.label}
                        {activeTab === t.key && (
                            <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-accent dark:bg-accent-dark" />
                        )}
                    </button>
                ))}
            </div>
            {/* Vertical splitter */}
            <div
                className="w-px self-stretch bg-line dark:bg-line-dark mx-2 my-1 flex-shrink-0"
                data-testid={`${prefix}-header-splitter`}
            />
            {/* Action buttons — collapsed behind `⋯` on mobile. */}
            <div className="flex items-center gap-2 flex-shrink-0">
                {isMobile ? (
                    <VirtualWorkspaceHeaderActionsMenu
                        actions={config.actions}
                        prefix={prefix}
                        isActionRunning={isActionRunning}
                        runAction={runAction}
                    />
                ) : (
                    config.actions.map(action => {
                        const running = isActionRunning(action.key);
                        return (
                            <button
                                key={action.key}
                                className="text-xs px-2.5 py-1 rounded border border-[#c8c8c8] dark:border-line-dark-strong bg-white dark:bg-line-dark hover:bg-hover dark:hover:bg-[#4a4a4a] text-[#333] dark:text-ink-dark disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                onClick={() => runAction(action)}
                                disabled={running}
                                data-testid={action.testId}
                                title={action.title}
                            >
                                {running ? action.busyLabel : action.idleLabel}
                            </button>
                        );
                    })
                )}
                {statusMsg && (
                    <span
                        className="text-xs text-[#666] dark:text-ink-dark-faint ml-1 whitespace-nowrap truncate max-w-[35vw] md:max-w-none"
                        data-testid={`${prefix}-status`}
                    >
                        {statusMsg}
                    </span>
                )}
            </div>
        </div>
    );
}
