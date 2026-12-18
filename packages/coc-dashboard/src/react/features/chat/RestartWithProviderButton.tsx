/**
 * "Restart with… ▾" split button for failed chats. Starts the same job over in
 * a new chat on a chosen provider via CreateChat retry_chat_id (+ model.provider).
 * Nothing is handed over between providers — only the original message is
 * re-sent — so this is not gated by `features.chatProviderSwitching`.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentProviderStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { getQuotaPercent, getTightestFiniteQuotaType, providerQuotas, type ProviderQuotaList } from '../../shared/quotaUtils';
import { useAgentProviders } from '../../hooks/useAgentProviders';
import { useAgentProvidersQuota } from '../../shared/useAgentProvidersQuota';
import { Dialog } from '../../ui/Dialog';
import { Button } from '../../ui/Button';
import { cn } from '../../ui/cn';
import { isConcreteChatProvider, type ConcreteChatProvider } from '../../utils/providerSelection';
import { isQuotaFailure } from '../../utils/quotaFailure';
import { getProviderLabel } from './ProviderBadge';

export interface RestartOption {
    provider: ConcreteChatProvider;
    isCurrent: boolean;
    /** Tightest finite quota remaining (0–100), or null when unknown/unlimited. */
    remainingPercent: number | null;
    resetDate?: string;
    /** Exhausted providers are listed but can't be picked. */
    disabled: boolean;
}

/** Enabled concrete providers plus the current one, annotated with quota. */
export function buildRestartOptions(
    providers: readonly AgentProviderStatus[],
    quotaData: ProviderQuotaList | null | undefined,
    currentProvider: ConcreteChatProvider,
): RestartOption[] {
    const options: RestartOption[] = [];
    for (const status of providers) {
        if (!isConcreteChatProvider(status.id)) continue;
        const isCurrent = status.id === currentProvider;
        if (!isCurrent && !(status.enabled && status.available)) continue;
        const quota = providerQuotas(quotaData).find(p => p.id === status.id && !p.quota.error)?.quota;
        const tightest = getTightestFiniteQuotaType(quota?.snapshots);
        const remainingPercent = tightest ? getQuotaPercent(tightest.remainingPercentage) : null;
        options.push({
            provider: status.id,
            isCurrent,
            remainingPercent,
            ...(tightest?.resetDate ? { resetDate: tightest.resetDate } : {}),
            disabled: remainingPercent === 0,
        });
    }
    if (!options.some(option => option.isCurrent)) {
        options.unshift({ provider: currentProvider, isCurrent: true, remainingPercent: null, disabled: false });
    }
    return options;
}

/**
 * Quota failure → the non-exhausted other provider with the most remaining
 * quota (unknown quota ranks last). Otherwise the same provider.
 */
export function pickDefaultRestartProvider(
    options: readonly RestartOption[],
    currentProvider: ConcreteChatProvider,
    error: string | null | undefined,
): ConcreteChatProvider {
    if (!isQuotaFailure(error)) return currentProvider;
    const candidates = options
        .filter(option => !option.isCurrent && !option.disabled)
        .sort((a, b) => (b.remainingPercent ?? -1) - (a.remainingPercent ?? -1));
    return candidates[0]?.provider ?? currentProvider;
}

function formatResetDate(resetDate: string | undefined): string | null {
    if (!resetDate) return null;
    const date = new Date(resetDate);
    return Number.isNaN(date.getTime()) ? null : date.toLocaleString();
}

export interface RestartWithProviderButtonProps {
    currentProvider: ConcreteChatProvider;
    /** Failure message; a quota error pre-selects another provider. */
    error?: string | null;
    /** User follow-ups after the first message — they won't be re-sent. */
    laterMessageCount: number;
    /** Owning clone server for remote workspaces. */
    baseUrl?: string;
    /** Routing target for the quota cache (clone base URL or workspace id). */
    quotaTarget?: string;
    busy?: boolean;
    onRestart: (provider: ConcreteChatProvider) => void;
    className?: string;
    /**
     * `restart` (default): start the job over in a new chat. `switch`: keep
     * this conversation and continue it on another provider (orchestrator
     * chats); the current provider is not offered.
     */
    variant?: 'restart' | 'switch';
}

export function RestartWithProviderButton({
    currentProvider,
    error,
    laterMessageCount,
    baseUrl,
    quotaTarget,
    busy = false,
    onRestart,
    className,
    variant = 'restart',
}: RestartWithProviderButtonProps) {
    const isSwitch = variant === 'switch';
    const { providers } = useAgentProviders(baseUrl);
    const { quotaData } = useAgentProvidersQuota(quotaTarget);
    const options = useMemo(
        () => buildRestartOptions(providers, quotaData, currentProvider)
            .filter(option => !(isSwitch && option.isCurrent)),
        [providers, quotaData, currentProvider, isSwitch],
    );
    const defaultProvider = pickDefaultRestartProvider(options, currentProvider, error);
    const verb = (label: string) => (isSwitch ? `Switch to ${label}` : `Restart on ${label}`);
    // Switching needs another provider to go to.
    if (isSwitch && !options.some(option => !option.disabled)) return null;
    const [menuOpen, setMenuOpen] = useState(false);
    const [confirmTarget, setConfirmTarget] = useState<ConcreteChatProvider | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!menuOpen) return;
        const onMouseDown = (e: MouseEvent) => {
            if (rootRef.current && !rootRef.current.contains(e.target as Node)) setMenuOpen(false);
        };
        document.addEventListener('mousedown', onMouseDown);
        return () => document.removeEventListener('mousedown', onMouseDown);
    }, [menuOpen]);

    const choose = (provider: ConcreteChatProvider) => {
        setMenuOpen(false);
        setConfirmTarget(provider);
    };
    const targetLabel = confirmTarget ? getProviderLabel(confirmTarget) : '';
    const segment = 'px-2.5 py-1 text-[12px] font-medium leading-none text-white bg-[#4a3bcc] hover:bg-[#6a5ce0] disabled:opacity-50 disabled:cursor-not-allowed';

    return (
        <div ref={rootRef} className={cn('relative inline-flex', className)} data-testid="restart-with-provider">
            <button
                type="button"
                className={cn(segment, 'rounded-l')}
                disabled={busy}
                onClick={() => choose(defaultProvider)}
                data-testid="restart-with-provider-primary"
            >
                {busy ? (isSwitch ? 'Switching…' : 'Restarting…') : `${verb(getProviderLabel(defaultProvider))}${isSwitch ? ' and resend' : ''}`}
            </button>
            <button
                type="button"
                className={cn(segment, 'rounded-r border-l border-white/30')}
                disabled={busy}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label={isSwitch ? 'Switch to another provider' : 'Restart with another provider'}
                onClick={() => setMenuOpen(open => !open)}
                data-testid="restart-with-provider-toggle"
            >
                ▾
            </button>
            {menuOpen && (
                <div
                    role="menu"
                    className="absolute left-0 top-full mt-1 z-30 min-w-[220px] rounded-md border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#252526] shadow-lg py-1"
                    data-testid="restart-with-provider-menu"
                >
                    {options.map(option => {
                        const label = getProviderLabel(option.provider);
                        const reset = option.disabled ? formatResetDate(option.resetDate) : null;
                        const quotaText = option.disabled
                            ? `No quota left${reset ? ` · resets ${reset}` : ''}`
                            : option.remainingPercent !== null ? `${option.remainingPercent}% left` : null;
                        return (
                            <button
                                key={option.provider}
                                type="button"
                                role="menuitem"
                                disabled={option.disabled}
                                onClick={() => choose(option.provider)}
                                className="w-full text-left px-3 py-1.5 text-[12px] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-black/[0.05] dark:hover:bg-white/[0.06] disabled:opacity-50 disabled:cursor-not-allowed"
                                data-testid={`restart-with-provider-option-${option.provider}`}
                            >
                                <div>
                                    {verb(label)}{option.isCurrent ? ' (same)' : ''}
                                    {option.provider === defaultProvider && <span className="ml-1 text-[#848484]">· suggested</span>}
                                </div>
                                {quotaText && <div className="text-[11px] text-[#848484]">{quotaText}</div>}
                            </button>
                        );
                    })}
                </div>
            )}
            <Dialog
                id="restart-with-provider-confirm"
                open={confirmTarget !== null}
                onClose={() => setConfirmTarget(null)}
                title={`${verb(targetLabel)}?`}
                footer={
                    <>
                        <Button variant="secondary" data-testid="restart-with-provider-cancel" onClick={() => setConfirmTarget(null)}>Cancel</Button>
                        <Button
                            variant="primary"
                            data-testid="restart-with-provider-confirm"
                            onClick={() => {
                                const target = confirmTarget;
                                setConfirmTarget(null);
                                if (target) onRestart(target);
                            }}
                        >
                            {verb(targetLabel)}
                        </Button>
                    </>
                }
            >
                {isSwitch ? (
                    <p data-testid="restart-with-provider-switch-body">
                        Continue this conversation on {targetLabel}? It gets the summary and messages since the last
                        compaction, then picks up where the last turn stopped. The conversation stays on {targetLabel} until
                        you switch again.
                    </p>
                ) : <p>
                    Start this job over on {targetLabel} in a new chat? Only your original message is re-sent.
                    Files changed by the previous run are not reverted.
                </p>}
                {!isSwitch && laterMessageCount > 0 && (
                    <p className="mt-2" data-testid="restart-with-provider-later-messages">
                        {laterMessageCount === 1 ? '1 later message won’t be re-sent.' : `${laterMessageCount} later messages won’t be re-sent.`}
                    </p>
                )}
            </Dialog>
        </div>
    );
}
