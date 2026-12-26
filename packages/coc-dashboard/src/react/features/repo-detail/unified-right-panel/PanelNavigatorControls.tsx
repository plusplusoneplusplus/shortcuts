/** The Search and Explorer buttons, in the toolbar row or at the end of the tab strip. */

import { cn } from '../../../ui/cn';
import { SearchIcon, type WorkspaceDockMode } from '../WorkspaceDockToggle';
import { UnifiedPanelTreeToggle } from './UnifiedPanelTreeToggle';
import { tr } from '../../../../i18n';
import type { PanelNavigator } from './usePanelNavigator';

interface PanelNavigatorControlsProps extends Pick<PanelNavigator, 'modeColumnVisible' | 'toggleNavigator'> {
    placement: 'toolbar' | 'strip';
    mode: WorkspaceDockMode;
}

export function PanelNavigatorControls({ placement, mode, modeColumnVisible, toggleNavigator }: PanelNavigatorControlsProps) {
    const active = modeColumnVisible && mode === 'search';
    const label = active ? tr('repoDetail.hideSearch') : tr('repoDetail.showSearch');
    return (
        <div className="flex flex-shrink-0 items-center" data-testid="unified-panel-navigator-controls">
            <button
                type="button"
                aria-label={label}
                aria-pressed={active}
                title={label}
                data-testid="unified-panel-search-toggle"
                data-placement={placement}
                onClick={() => toggleNavigator('search')}
                className={cn(
                    'flex flex-shrink-0 cursor-pointer items-center justify-center border-none bg-transparent p-0',
                    'text-ink-soft hover:text-[#1f1f1f] focus-visible:outline-none focus-visible:ring-1',
                    'focus-visible:ring-inset focus-visible:ring-accent dark:text-ink-dark-muted dark:hover:text-white',
                    'dark:focus-visible:ring-accent-dark',
                    placement === 'strip'
                        ? 'h-[35px] w-8 border-l border-[#e5e5e5] dark:border-[#333]'
                        : 'tap-target h-5 w-5',
                    active && 'text-accent dark:text-accent-dark',
                )}
            >
                <SearchIcon />
            </button>
            <UnifiedPanelTreeToggle
                open={modeColumnVisible && mode === 'explorer'}
                onToggle={() => toggleNavigator('explorer')}
                placement={placement}
            />
        </div>
    );
}
