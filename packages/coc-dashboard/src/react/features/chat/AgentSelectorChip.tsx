/**
 * AgentSelectorChip — compact toolbar chip for selecting the AI agent provider.
 *
 * Shows the active agent (Auto / Copilot / Codex / Claude) and opens a popover
 * to switch. A provider the caller marks disabled-by-admin or unavailable is
 * greyed out, with its reason in the row's tooltip.
 *
 * Visual style mirrors the existing model picker chip in NewChatArea/FollowUpInputArea.
 */

import { useRef, useState, useEffect, useId, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPanelPosition, type AnchoredPanelPlacement } from '../../shared/useAnchoredPanelPosition';
import { cn } from '../../ui/cn';
import { HoverTip, useHoverTip } from '../../ui/HoverTip';
import type { AgentSelectorProvider, ChatProvider, ConcreteChatProvider } from '../../utils/providerSelection';
export type { AgentSelectorProvider, ChatProvider, ConcreteChatProvider };

export interface AgentSelectorChipProps {
    providers: readonly AgentSelectorProvider[];
    loading: boolean;
    selected: ChatProvider;
    onChange: (provider: ChatProvider) => void;
    disabled?: boolean;
    disabledReason?: string;
    mobileTapTarget?: boolean;
    /**
     * Render icon-only at every viewport: drops the provider name label,
     * keeping it in the title/aria-label. Driven by the composer's
     * container-width signal for very narrow panes (unlike `mobileTapTarget`,
     * whose label hiding is viewport-gated via `sm:`).
     */
    iconOnly?: boolean;
    /** Extra classes for the provider name label (e.g. a container-query hide). */
    labelClassName?: string;
    /** Optional focus target for dialogs opened from this chip. */
    buttonRef?: RefObject<HTMLButtonElement>;
    /** Composers open upward; inline/modal job controls prefer below. */
    menuPlacement?: AnchoredPanelPlacement;
    /** Model the chat runs (or will run) on, shown in the hover tip. */
    model?: string;
}

function CodexIcon() {
    return (
        <svg width="9" height="9" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="shrink-0">
            <polygon
                points="8,1 14,4.5 14,11.5 8,15 2,11.5 2,4.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinejoin="round"
            />
        </svg>
    );
}

function CopilotIcon() {
    return (
        <svg width="9" height="9" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="shrink-0">
            <circle cx="8" cy="5" r="3" stroke="currentColor" strokeWidth="1.4" />
            <path d="M2 14c0-3.3 2.7-6 6-6s6 2.7 6 6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
    );
}

function ClaudeIcon() {
    return (
        <svg width="9" height="9" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="shrink-0">
            <path
                d="M8 1l2 5.5L16 8l-6 1.5L8 15l-2-5.5L0 8l6-1.5z"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinejoin="round"
            />
        </svg>
    );
}

function AutoIcon() {
    return (
        <svg width="9" height="9" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="shrink-0">
            <path d="M8 2v3M8 11v3M3.8 4.2l2.1 2.1M10.1 9.7l2.1 2.1M2 8h3M11 8h3M3.8 11.8l2.1-2.1M10.1 6.3l2.1-2.1" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
            <circle cx="8" cy="8" r="1.7" stroke="currentColor" strokeWidth="1.35" />
        </svg>
    );
}

const PROVIDER_LABELS: Record<string, string> = {
    auto: 'Auto', copilot: 'Copilot', codex: 'Codex', claude: 'Claude', opencode: 'OpenCode', freehand: 'Freehand',
};

/** Display name of a provider: the caller's label when listed, else a built-in name. */
export function providerLabel(id: ChatProvider, providers: readonly AgentSelectorProvider[] = []): string {
    return providers.find(p => p.id === id)?.label || PROVIDER_LABELS[id] || id;
}

function ProviderIcon({ id }: { id: string }) {
    if (id === 'auto') return <AutoIcon />;
    if (id === 'codex') return <CodexIcon />;
    if (id === 'claude') return <ClaudeIcon />;
    return <CopilotIcon />;
}

export function AgentSelectorChip({ providers, loading, selected, onChange, disabled, disabledReason, mobileTapTarget = false, iconOnly = false, labelClassName, buttonRef, menuPlacement = 'up', model }: AgentSelectorChipProps) {
    const [open, setOpen] = useState(false);
    const containerRef = useRef<HTMLDivElement>(null);
    const localButtonRef = useRef<HTMLButtonElement>(null);
    const triggerRef = buttonRef ?? localButtonRef;
    const panelRef = useRef<HTMLDivElement>(null);
    const menuId = useId();
    const position = useAnchoredPanelPosition({
        open, placement: menuPlacement, align: 'left', constrainHeight: true,
        triggerRef, panelRef,
    });

    useEffect(() => {
        if (open) {
            const panel = panelRef.current;
            (panel?.querySelector<HTMLButtonElement>('[aria-selected="true"]:not(:disabled)')
                ?? panel?.querySelector<HTMLButtonElement>('button:not(:disabled)'))?.focus();
        }
    }, [open]);

    // Close the menu when clicking outside
    useEffect(() => {
        if (!open) return;
        function handleClick(e: MouseEvent) {
            if (!containerRef.current?.contains(e.target as Node) && !panelRef.current?.contains(e.target as Node)) {
                setOpen(false);
            }
        }
        document.addEventListener('mousedown', handleClick);
        return () => document.removeEventListener('mousedown', handleClick);
    }, [open]);

    const selectedLabel = providerLabel(selected, providers);
    const title = loading
        ? 'Loading agent providers'
        : disabled
            ? `Agent: ${selectedLabel}${disabledReason ? ` (${disabledReason})` : ''}`
            : `Agent: ${selectedLabel} (click to switch)`;
    const hover = useHoverTip(triggerRef, open);
    const trimmedModel = model?.trim();

    return (
        <div ref={containerRef} className="relative shrink-0" data-testid="agent-selector-chip-container" {...hover.containerProps}>
            <button
                ref={triggerRef}
                type="button"
                disabled={disabled || loading}
                onClick={() => setOpen(o => !o)}
                onKeyDown={e => {
                    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                        e.preventDefault();
                        setOpen(true);
                    }
                }}
                className={cn(
                    'ctool shrink-0 inline-flex items-center gap-1 rounded-sm text-[11px]',
                    mobileTapTarget ? 'h-8 w-8 justify-center px-0 sm:w-auto sm:px-2 lg:h-[22px] lg:px-1.5' : 'h-[22px] px-1.5',
                    'text-[#5a5a5a] dark:text-[#cccccc]',
                    'hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] hover:text-[#1e1e1e]',
                    'focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5b4bdb]/50',
                    'min-w-0 max-w-[40vw] sm:max-w-[140px] transition-colors',
                    'disabled:opacity-50 disabled:cursor-not-allowed',
                )}
                data-testid="agent-selector-chip-btn"
                aria-haspopup="listbox"
                aria-expanded={open}
                aria-controls={open ? menuId : undefined}
                aria-label={title}
                aria-describedby={hover.describedBy}
            >
                <ProviderIcon id={selected} />
                {!iconOnly && (
                    <span
                        data-testid="agent-selector-chip-label"
                        className={cn(
                            'font-mono text-[10.5px] font-medium text-[#848484] dark:text-[#999] truncate',
                            mobileTapTarget && 'hidden sm:inline',
                            labelClassName,
                        )}
                    >
                        {selectedLabel}
                    </span>
                )}
                <svg
                    width="7" height="7"
                    viewBox="0 0 8 6"
                    fill="none"
                    aria-hidden="true"
                    className="shrink-0 opacity-60"
                >
                    <path d="M1 1l3 3 3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
            </button>

            {open && createPortal(
                <div
                    ref={panelRef}
                    id={menuId}
                    style={{ position: 'fixed', ...position, maxWidth: 'calc(100vw - 16px)' }}
                    className={cn(
                        'z-[10003] overflow-y-auto',
                        'min-w-[min(140px,calc(100vw-16px))] py-0.5 rounded-md shadow-lg',
                        'bg-white dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c]',
                    )}
                    role="listbox"
                    aria-label="Select agent provider"
                    data-testid="agent-selector-menu"
                    onBlur={e => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node) && e.relatedTarget !== triggerRef.current) setOpen(false);
                    }}
                    onKeyDown={e => {
                        if (e.key === 'Escape') {
                            e.preventDefault();
                            e.stopPropagation();
                            setOpen(false);
                            triggerRef.current?.focus();
                        } else if (e.key === 'Tab') {
                            e.preventDefault();
                            // Move in the trigger's tab order, excluding the portal.
                            const controls = Array.from(document.querySelectorAll<HTMLElement>(
                                'button, a[href], input, select, textarea, [tabindex], [contenteditable="true"]',
                            )).filter(control => control.tabIndex >= 0 && !control.matches(':disabled')
                                && !panelRef.current?.contains(control)
                                && !control.closest('[inert]') && control.getClientRects().length > 0
                                && getComputedStyle(control).visibility !== 'hidden');
                            controls.sort((a, b) => (a.tabIndex || Infinity) - (b.tabIndex || Infinity));
                            const current = controls.indexOf(triggerRef.current!);
                            const next = (current + (e.shiftKey ? -1 : 1) + controls.length) % controls.length;
                            (controls[next] ?? triggerRef.current)?.focus();
                            setOpen(false);
                        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
                            e.preventDefault();
                            const options = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
                            const current = options.indexOf(document.activeElement as HTMLButtonElement);
                            const index = e.key === 'Home' ? 0 : e.key === 'End' ? options.length - 1
                                : (current + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
                            options[index]?.focus();
                        }
                    }}
                >
                    {providers.map(provider => {
                        const isSelected = provider.id === selected;
                        const isDisabled = !provider.enabled || !provider.available;
                        return (
                            <button
                                key={provider.id}
                                type="button"
                                role="option"
                                aria-selected={isSelected}
                                disabled={isDisabled}
                                onClick={() => {
                                    if (!isDisabled) {
                                        onChange(provider.id as ChatProvider);
                                        setOpen(false);
                                        triggerRef.current?.focus();
                                    }
                                }}
                                title={isDisabled
                                    ? (provider.reason
                                        ?? (!provider.enabled ? `${provider.label} is disabled by admin` : `${provider.label} is unavailable`))
                                    : undefined}
                                className={cn(
                                    'w-full flex items-start gap-1.5 px-2 py-1.5 text-left text-[12px]',
                                    'transition-colors',
                                    isSelected
                                        ? 'bg-[#f3f3f3] dark:bg-[#2a2d2e] text-[#1e1e1e] dark:text-[#cccccc]'
                                        : 'text-[#1e1e1e] dark:text-[#cccccc]',
                                    !isDisabled && !isSelected
                                        ? 'hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e]'
                                        : '',
                                    isDisabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer',
                                )}
                                data-testid={`agent-option-${provider.id}`}
                            >
                                <span className="mt-0.5 shrink-0">
                                    <ProviderIcon id={provider.id} />
                                </span>
                                {/* Disabled providers rely on the grey opacity-50
                                     row and the title-attribute tooltip (set
                                     above) to convey the reason. The inline
                                     "Disabled by admin" subtitle is intentionally
                                     omitted so the menu stays compact. */}
                                <span className="font-medium leading-tight min-w-0 truncate">{provider.label}</span>
                                {isSelected && (
                                    <svg width="10" height="10" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="shrink-0 ml-auto mt-0.5 text-[#5b4bdb] dark:text-[#8577f5]">
                                        <path d="M3 8l4 4 6-7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                                    </svg>
                                )}
                            </button>
                        );
                    })}
                </div>, document.body,
            )}
            <HoverTip
                hover={hover}
                heading={loading ? 'Loading agent providers' : selectedLabel}
                lines={loading ? [] : [
                    selected === 'auto' ? 'Provider and model picked when the chat is scheduled' : trimmedModel && `Model: ${trimmedModel}`,
                    disabled ? (disabledReason ? `Locked: ${disabledReason}` : 'Locked') : 'Click to switch provider',
                ]}
                data-testid="agent-selector-hover-tip"
            />
        </div>
    );
}
