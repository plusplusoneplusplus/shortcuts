import { useRef, useState, type ReactNode } from 'react';
import { Spinner } from '../../../ui/Spinner';
import { useDismiss } from '../../../hooks/ui/useDismiss';
import { tr } from '../../../../i18n';

/** One entry in a section header's overflow (⋯) menu. */
export interface NotesSectionHeaderAction {
    /** Stable id — also used to build the action's `data-testid`. */
    id: string;
    label: string;
    onSelect: () => void;
    disabled?: boolean;
    /** Renders the item in the destructive (red) style. */
    danger?: boolean;
    /** Tooltip, typically the reason a disabled action is unavailable. */
    title?: string;
}

export interface NotesSectionHeaderProps {
    /** Section title — a notes root's label, or "Recents". */
    label: string;
    expanded: boolean;
    onToggle: () => void;
    /** Muted page count rendered after the label. Omit to hide. */
    count?: number;
    /** Marks the section as the default managed root (📓 vs 📁). */
    isDefault?: boolean;
    /** Section cannot be removed — renders a 🔒 affordance. */
    isProtected?: boolean;
    /** Tooltip explaining why the section is protected. */
    protectedReason?: string;
    /** Overflow menu entries. When empty/omitted the ⋯ button is not rendered. */
    actions?: NotesSectionHeaderAction[];
    /** Base `data-testid`; child testids are derived from it. */
    testId?: string;
    /** Optional leading glyph override. Falls back to the root icons. */
    icon?: ReactNode;
    /** A refresh is in flight — shows a small inline spinner beside the label. */
    busy?: boolean;
}

/**
 * Sticky, collapsible header for one notes sidebar section.
 *
 * Sections stack inside a single shared scroll container, so the header pins
 * itself to the top of that container while its own body is in view.
 */
export function NotesSectionHeader({
    label,
    expanded,
    onToggle,
    count,
    isDefault,
    isProtected,
    protectedReason,
    actions,
    testId = 'notes-section-header',
    icon,
    busy,
}: NotesSectionHeaderProps) {
    const [menuOpen, setMenuOpen] = useState(false);
    const menuRef = useRef<HTMLDivElement>(null);
    const hasActions = Boolean(actions && actions.length > 0);

    useDismiss(menuOpen, [menuRef], () => setMenuOpen(false));

    return (
        <div
            className="sticky top-0 z-10 flex items-center gap-1 px-2 py-1 bg-gh-panel dark:bg-panel-dark border-b border-[#eaeef2] dark:border-line-dark"
            data-testid={testId}
            data-expanded={expanded ? 'true' : 'false'}
        >
            <button
                type="button"
                className="flex-1 min-w-0 flex items-center gap-1 text-left text-[12px] font-semibold uppercase tracking-wide text-gh-ink-soft dark:text-ink-dark-muted hover:text-gh-ink dark:hover:text-ink-dark rounded px-0.5 py-0.5"
                onClick={onToggle}
                aria-expanded={expanded}
                data-testid={`${testId}-toggle`}
                title={label}
            >
                <svg
                    className={`w-3 h-3 flex-shrink-0 opacity-70 transition-transform ${expanded ? '' : '-rotate-90'}`}
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                >
                    <path d="M4 6l4 4 4-4" />
                </svg>
                <span aria-hidden="true">{icon ?? (isDefault ? '📓' : '📁')}</span>
                <span className="truncate normal-case">{label}</span>
                {typeof count === 'number' && (
                    <span
                        className="flex-shrink-0 font-normal text-[11px] text-[#8c959f] dark:text-[#777]"
                        data-testid={`${testId}-count`}
                    >
                        {count}
                    </span>
                )}
            </button>
            {busy && (
                <span
                    className="flex-shrink-0 text-[#8c959f] dark:text-[#777]"
                    data-testid={`${testId}-busy`}
                    title={tr('notes.refreshing')}
                >
                    <Spinner size="sm" />
                </span>
            )}
            {isProtected && (
                <span
                    className="flex-shrink-0 text-[11px]"
                    data-testid={`${testId}-protected`}
                    title={protectedReason ?? tr('notes.protectedRoot')}
                    aria-label={tr('notes.protectedRoot')}
                >
                    🔒
                </span>
            )}
            {hasActions && (
                <div className="relative flex-shrink-0" ref={menuRef}>
                    <button
                        type="button"
                        className="inline-flex items-center justify-center w-5 h-5 rounded text-gh-ink-soft dark:text-ink-dark-muted hover:bg-[#eaeef2] dark:hover:bg-hover-dark"
                        onClick={() => setMenuOpen(prev => !prev)}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        aria-label={tr('notes.labelSectionOptions', { label })}
                        title={tr('notes.sectionOptions')}
                        data-testid={`${testId}-menu-btn`}
                    >
                        <span aria-hidden="true" className="leading-none">⋯</span>
                    </button>
                    {menuOpen && (
                        <div
                            className="absolute right-0 top-full mt-1 z-30 min-w-[180px] bg-white dark:bg-panel-dark border border-gh-line dark:border-line-dark rounded-md shadow-[0_8px_24px_rgba(140,149,159,0.2)] py-1"
                            role="menu"
                            data-testid={`${testId}-menu`}
                        >
                            {actions!.map(action => (
                                <button
                                    key={action.id}
                                    type="button"
                                    role="menuitem"
                                    className={`w-full text-left px-3 py-1.5 text-xs normal-case disabled:opacity-50 disabled:cursor-not-allowed ${
                                        action.danger
                                            ? 'text-gh-danger dark:text-[#ff7b72] hover:bg-[#ffebe9] dark:hover:bg-[#3c1f1f]'
                                            : 'text-gh-ink dark:text-ink-dark hover:bg-gh-panel dark:hover:bg-hover-dark'
                                    }`}
                                    disabled={action.disabled}
                                    title={action.title}
                                    onClick={() => {
                                        setMenuOpen(false);
                                        action.onSelect();
                                    }}
                                    data-testid={`${testId}-action-${action.id}`}
                                >
                                    {action.label}
                                </button>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
