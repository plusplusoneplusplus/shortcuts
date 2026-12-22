/**
 * "Restart with… ▾" split button for failed chats. Nothing is handed over between providers: only the original
 * message is re-sent.
 */
import { useMemo, useRef, useState } from 'react';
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
import { useDismiss } from '../../hooks/ui/useDismiss';
import { locale, tr } from '../../../i18n';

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
    return Number.isNaN(date.getTime()) ? null : date.toLocaleString(locale);
}

export interface RestartWithProviderButtonProps {
    currentProvider: ConcreteChatProvider;
    /** Failure message; a quota error pre-selects another provider. */
    error?: string | null;
    /** The owning server will restart this unavailable Copilot model with Auto. */
    restartWithAuto?: boolean;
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
     * `restart` (default): start the job over in a new chat. `switch`: keep this conversation and continue it on
     * another provider (orchestrator chats); the current provider is not offered.
     */
    variant?: 'restart' | 'switch';
}

export function RestartWithProviderButton({
    currentProvider,
    error,
    restartWithAuto = false,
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
    const defaultProvider = restartWithAuto && !isSwitch
        ? currentProvider
        : pickDefaultRestartProvider(options, currentProvider, error);
    const verb = (label: string) => (isSwitch ? tr('chat.switchToLabel', { label }) : tr('chat.restartOnLabel', { label }));
    // Switching needs another provider to go to.
    if (isSwitch && !options.some(option => !option.disabled)) return null;
    const [menuOpen, setMenuOpen] = useState(false);
    const [confirmTarget, setConfirmTarget] = useState<ConcreteChatProvider | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);

    useDismiss(menuOpen, [rootRef], () => setMenuOpen(false));

    const choose = (provider: ConcreteChatProvider) => {
        setMenuOpen(false);
        setConfirmTarget(provider);
    };
    const targetLabel = confirmTarget ? getProviderLabel(confirmTarget) : '';
    const restartLabel = (provider: ConcreteChatProvider) =>
        restartWithAuto && !isSwitch && provider === currentProvider
            ? tr('chat.restartWithAuto')
            : verb(getProviderLabel(provider));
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
                {busy ? (isSwitch ? tr('chat.switching') : tr('chat.restarting')) : isSwitch ? tr('chat.switchToProviderAndResend', { provider: getProviderLabel(defaultProvider) }) : restartLabel(defaultProvider)}
            </button>
            <button
                type="button"
                className={cn(segment, 'rounded-r border-l border-white/30')}
                disabled={busy}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label={isSwitch ? tr('chat.switchToAnotherProvider') : tr('chat.restartWithAnotherProvider')}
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
                        const reset = option.disabled ? formatResetDate(option.resetDate) : null;
                        const quotaText = option.disabled
                            ? tr('chat.noQuotaLeftValue', { value: reset ? ` ${tr('chat.resetsReset', { reset })}` : '' })
                            : option.remainingPercent !== null ? tr('chat.remainingPercentLeft', { remainingPercent: option.remainingPercent }) : null;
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
                                    {restartLabel(option.provider)}{option.isCurrent ? ` ${tr('chat.same')}` : ''}
                                    {option.provider === defaultProvider && <span className="ml-1 text-[#848484]">{tr('chat.suggested')}</span>}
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
                title={`${confirmTarget ? restartLabel(confirmTarget) : ''}?`}
                footer={
                    <>
                        <Button variant="secondary" data-testid="restart-with-provider-cancel" onClick={() => setConfirmTarget(null)}>{tr('common.cancel')}</Button>
                        <Button
                            variant="primary"
                            data-testid="restart-with-provider-confirm"
                            onClick={() => {
                                const target = confirmTarget;
                                setConfirmTarget(null);
                                if (target) onRestart(target);
                            }}
                        >
                            {confirmTarget ? restartLabel(confirmTarget) : ''}
                        </Button>
                    </>
                }
            >
                {isSwitch ? (
                    <p data-testid="restart-with-provider-switch-body">
                        {tr('chat.continueThisConversationOnTargetLabelIt', { targetLabel })}
                    </p>
                ) : <p>
                    {tr('chat.startThisJobOverOnTargetLabel', { targetLabel })}
                </p>}
                {!isSwitch && laterMessageCount > 0 && (
                    <p className="mt-2" data-testid="restart-with-provider-later-messages">
                        {laterMessageCount === 1 ? tr('chat.n1LaterMessageWontBeRe') : tr('chat.laterMessageCountLaterMessagesWontBeRe', { laterMessageCount })}
                    </p>
                )}
            </Dialog>
        </div>
    );
}
