import { useEffect, useMemo, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import type { AgentProviderId } from '@plusplusoneplusplus/coc-shared/coc';
import { useAnchoredPanelPosition } from './useAnchoredPanelPosition';
import {
    formatQuotaTypeLabel,
    getFiniteQuotaTypes,
    getMostConstrainedProviderQuota,
    getQuotaPercent,
    getQuotaRiskClasses,
    getQuotaUsedPercent,
    getTightestFiniteQuotaType,
    getUnlimitedQuotaTypes,
    providerQuotas,
    type ProviderQuotaEntry,
} from './quotaUtils';
import {
    useAgentProvidersQuota,
    AGENT_PROVIDER_QUOTA_POLL_MS,
    type AgentProvidersQuotaRoutingTarget,
} from './useAgentProvidersQuota';
import { Spinner } from '../ui';
import { cn } from '../ui/cn';

export { AGENT_PROVIDER_QUOTA_POLL_MS };

export const PROVIDER_LABELS: Record<AgentProviderId, string> = {
    copilot: 'Copilot',
    codex: 'Codex',
    claude: 'Claude',
    opencode: 'OpenCode',
    freehand: 'Freehand',
};

function formatLastUpdated(lastUpdated: string | null | undefined): string {
    if (!lastUpdated) {
        return 'Last updated: not yet';
    }
    const timestamp = Date.parse(lastUpdated);
    if (!Number.isFinite(timestamp)) {
        return 'Last updated: unknown';
    }
    const diffSeconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (diffSeconds < 60) {
        return `Last updated ${diffSeconds}s ago`;
    }
    const minutes = Math.floor(diffSeconds / 60);
    if (minutes < 60) {
        return `Last updated ${minutes}m ago`;
    }
    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
        return `Last updated ${hours}h ago`;
    }
    return `Last updated ${Math.floor(hours / 24)}d ago`;
}

function formatTimeRemaining(deltaMs: number): string {
    if (deltaMs <= 0) {
        return 'due';
    }
    const totalMinutes = Math.floor(deltaMs / 60_000);
    const days = Math.floor(totalMinutes / (60 * 24));
    const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0) {
        return `${days}d ${hours}h left`;
    }
    return `${hours}h ${minutes}m left`;
}

export function formatResetDate(resetDate: string | undefined, now: number = Date.now()): string {
    if (!resetDate) {
        return 'Reset not reported';
    }
    const timestamp = Date.parse(resetDate);
    if (!Number.isFinite(timestamp)) {
        return 'Reset not reported';
    }
    // Minute-level UTC timestamp (YYYY-MM-DD HH:MM) keeps the absolute reset
    // unambiguous and deterministic across timezones.
    const absolute = new Date(timestamp).toISOString().slice(0, 16).replace('T', ' ');
    return `Reset ${absolute} · ${formatTimeRemaining(timestamp - now)}`;
}

function getGaugeColor(remainingPercent: number | null): string {
    if (remainingPercent === null) {
        return '#8c959f';
    }
    if (remainingPercent < 25) {
        return '#d1242f';
    }
    if (remainingPercent < 50) {
        return '#bf8700';
    }
    return '#1a7f37';
}

function getGaugeBackground(usedPercent: number, color: string): string {
    return `conic-gradient(${color} ${usedPercent}%, transparent 0)`;
}

export function renderQuotaPie({ usedPercent, remainingPercent, testId }: { usedPercent: number; remainingPercent: number | null; testId: string }) {
    const color = getGaugeColor(remainingPercent);
    const background = getGaugeBackground(usedPercent, color);
    return (
        <span
            className="relative inline-flex h-5 w-5 items-center justify-center rounded-full border border-[#d0d7de] dark:border-[#3c3c3c] text-[10px] leading-none text-[#57606a] dark:text-[#999]"
            style={{ background }}
            data-testid={testId}
            data-used-percent={usedPercent}
            data-gauge-background={background}
            aria-hidden="true"
        >
            <span className="absolute inset-[4px] rounded-full bg-[#f3f3f3] dark:bg-[#252526]" />
            <span className="relative">◔</span>
        </span>
    );
}

function renderProviderQuotaRow(provider: ProviderQuotaEntry) {
    const label = PROVIDER_LABELS[provider.id] ?? provider.id;
    const tightest = getTightestFiniteQuotaType(provider.quota.snapshots);
    const unlimitedTypes = getUnlimitedQuotaTypes(provider.quota.snapshots);

    if (provider.quota.error) {
        return (
            <div key={provider.id} className="px-3 py-2 border-b border-[#f0f0f0] dark:border-[#2d2d2d] last:border-b-0" data-testid={`quota-provider-row-${provider.id}`}>
                <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-[#1e1e1e] dark:text-[#cccccc]">{label}</span>
                    <span className="rounded-full border border-[#ffd7d5] dark:border-[#5a1e1e] bg-[#fff1f0] dark:bg-[#2a1215] px-2 py-0.5 text-[10px] font-semibold text-[#cf222e] dark:text-[#ff938a]">
                        Error
                    </span>
                </div>
                <div className="mt-1 text-xs text-[#6e6e6e] dark:text-[#999]">{provider.quota.error}</div>
            </div>
        );
    }

    if (tightest) {
        const finiteTypes = getFiniteQuotaTypes(provider.quota.snapshots);
        const remainingPercent = getQuotaPercent(tightest.remainingPercentage);
        const usedPercent = getQuotaUsedPercent(tightest.remainingPercentage);
        const risk = getQuotaRiskClasses(remainingPercent);
        return (
            <div key={provider.id} className="px-3 py-2 border-b border-[#f0f0f0] dark:border-[#2d2d2d] last:border-b-0" data-testid={`quota-provider-row-${provider.id}`}>
                <div className="flex items-start gap-2">
                    {renderQuotaPie({ usedPercent, remainingPercent, testId: `quota-provider-gauge-${provider.id}` })}
                    <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-medium text-[#1e1e1e] dark:text-[#cccccc]">{label}</span>
                            <span className="text-[10px] font-semibold uppercase tracking-wide text-[#6e6e6e] dark:text-[#999]">{risk.badgeLabel}</span>
                        </div>
                        {finiteTypes.map((quotaType, index) => (
                            <div
                                key={`${quotaType.type}-${quotaType.resetDate || index}`}
                                className="mt-1"
                                data-testid={`quota-provider-window-${provider.id}-${quotaType.type}`}
                            >
                                <div className="flex items-center justify-between gap-2 text-xs">
                                    <span className="font-medium text-[#57606a] dark:text-[#adbac7]">{formatQuotaTypeLabel(quotaType.type)}</span>
                                    <span className="text-[#6e6e6e] dark:text-[#999]">{quotaType.usedRequests} / {quotaType.entitlementRequests} used</span>
                                </div>
                                <div className="mt-0.5 text-[11px] text-[#6e6e6e] dark:text-[#999]">{formatResetDate(quotaType.resetDate)}</div>
                            </div>
                        ))}
                    </div>
                </div>
            </div>
        );
    }

    if (unlimitedTypes.length > 0) {
        return (
            <div key={provider.id} className="px-3 py-2 border-b border-[#f0f0f0] dark:border-[#2d2d2d] last:border-b-0" data-testid={`quota-provider-row-${provider.id}`}>
                <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-[#1e1e1e] dark:text-[#cccccc]">{label}</span>
                    <span className="rounded-full border border-[#aceebb] dark:border-[#315f3a] bg-[#dafbe1] dark:bg-[#15331d] px-2 py-0.5 text-[10px] font-semibold text-[#1a7f37] dark:text-[#7ee787]">
                        Unlimited
                    </span>
                </div>
                <div className="mt-1 text-xs text-[#6e6e6e] dark:text-[#999]">
                    {unlimitedTypes.length} unlimited pool{unlimitedTypes.length !== 1 ? 's' : ''}
                </div>
            </div>
        );
    }

    return (
        <div key={provider.id} className="px-3 py-2 border-b border-[#f0f0f0] dark:border-[#2d2d2d] last:border-b-0" data-testid={`quota-provider-row-${provider.id}`}>
            <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-[#1e1e1e] dark:text-[#cccccc]">{label}</span>
                <span className="rounded-full border border-[#d0d7de] dark:border-[#3c3c3c] px-2 py-0.5 text-[10px] font-semibold text-[#6e6e6e] dark:text-[#999]">
                    No data
                </span>
            </div>
            <div className="mt-1 text-xs text-[#6e6e6e] dark:text-[#999]">Provider returned no quota snapshots</div>
        </div>
    );
}

export interface AgentProviderQuotaIndicatorProps {
    /** Which way the dropdown panel opens relative to the gauge. `down` is the
     *  historic topbar behavior (right-aligned, opens downward); `up` is for
     *  bottom-docked placements (sidebar footer) where the panel opens upward
     *  and is left-aligned to avoid overflowing off-screen. */
    placement?: 'down' | 'up';
    routingTarget?: AgentProvidersQuotaRoutingTarget;
    /**
     * Collapsed-rail node for a second gauge trigger. Both triggers share this
     * indicator's quota state and dropdown; the rail one opens it to the right.
     */
    railContainer?: HTMLElement | null;
}

export function agentProviderQuotaIndicator({ placement = 'down', routingTarget, railContainer }: AgentProviderQuotaIndicatorProps = {}) {
    const [open, setOpen] = useState(false);
    const [anchor, setAnchor] = useState<'main' | 'rail'>('main');
    const { quotaData, loading, refreshing, error, refresh: refreshQuota } = useAgentProvidersQuota(routingTarget);
    const buttonRef = useRef<HTMLButtonElement>(null);
    const railButtonRef = useRef<HTMLButtonElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const fromRail = anchor === 'rail' && railContainer != null;
    const panelPlacement = fromRail ? 'right' : placement;
    const panelPos = useAnchoredPanelPosition({
        open,
        placement: panelPlacement,
        triggerRef: fromRail ? railButtonRef : buttonRef,
        panelRef,
        anchorKey: anchor,
    });
    const toggle = (from: 'main' | 'rail') => {
        setAnchor(from);
        setOpen(prev => !prev || anchor !== from);
    };

    // Expanding the sidebar removes the rail trigger; drop a panel anchored to it.
    useEffect(() => {
        if (anchor === 'rail' && !railContainer) {
            setOpen(false);
            setAnchor('main');
        }
    }, [anchor, railContainer]);

    useEffect(() => {
        if (!open) {
            return;
        }
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setOpen(false);
            }
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [open]);

    useEffect(() => {
        if (!open) {
            return;
        }
        const handleClick = (event: MouseEvent) => {
            const target = event.target as Node;
            if (
                panelRef.current && !panelRef.current.contains(target) &&
                !buttonRef.current?.contains(target) &&
                !railButtonRef.current?.contains(target)
            ) {
                setOpen(false);
            }
        };
        document.addEventListener('mousedown', handleClick);
        return () => document.removeEventListener('mousedown', handleClick);
    }, [open]);

    const constrainedQuota = useMemo(
        () => getMostConstrainedProviderQuota(quotaData, providerQuotas(quotaData).map(provider => provider.id)),
        [quotaData],
    );
    const unlimitedCount = useMemo(
        () => providerQuotas(quotaData).flatMap(provider => provider.quota.error ? [] : getUnlimitedQuotaTypes(provider.quota.snapshots)).length,
        [quotaData],
    );
    const usedPercent = constrainedQuota?.usedPercent ?? 0;
    const remainingPercent = constrainedQuota?.remainingPercent ?? null;
    const state = error && !quotaData
        ? 'error'
        : constrainedQuota
            ? 'finite'
            : unlimitedCount > 0
                ? 'neutral'
                : loading
                    ? 'loading'
                    : 'neutral';
    const title = constrainedQuota
        ? `${PROVIDER_LABELS[constrainedQuota.provider.id] ?? constrainedQuota.provider.id} ${formatQuotaTypeLabel(constrainedQuota.quotaType.type)} quota: ${usedPercent}% used`
        : unlimitedCount > 0
            ? 'Agent provider quota: unlimited'
            : error
                ? `Agent provider quota: ${error}`
                : 'Agent provider quota';

    return (
        <div className="relative hidden md:block" data-testid="agent-provider-quota-container">
            <button
                ref={buttonRef}
                className={cn(
                    'h-7 w-7 md:h-8 md:w-8 inline-flex items-center justify-center rounded touch-target relative',
                    open && !fromRail
                        ? 'bg-[#5b4bdb] text-white'
                        : 'hover:bg-black/[0.05] dark:hover:bg-white/[0.08]',
                )}
                aria-label="Agent provider quota"
                title={title}
                data-testid="agent-provider-quota-indicator"
                data-state={state}
                data-used-percent={usedPercent}
                onClick={() => toggle('main')}
            >
                {renderQuotaPie({ usedPercent, remainingPercent, testId: 'agent-provider-quota-gauge' })}
            </button>

            {railContainer && ReactDOM.createPortal(
                <div className="hidden md:block" data-testid="rail-agent-provider-quota-container">
                    <button
                        ref={railButtonRef}
                        type="button"
                        className={cn(
                            'w-7 h-7 flex items-center justify-center rounded',
                            open && fromRail
                                ? 'bg-[#5b4bdb] text-white'
                                : 'hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d]',
                        )}
                        aria-label="Agent provider quota"
                        aria-haspopup="dialog"
                        aria-expanded={open && fromRail}
                        title={title}
                        data-testid="rail-agent-provider-quota-indicator"
                        data-state={state}
                        data-used-percent={usedPercent}
                        onClick={() => toggle('rail')}
                    >
                        {renderQuotaPie({ usedPercent, remainingPercent, testId: 'rail-agent-provider-quota-gauge' })}
                    </button>
                </div>,
                railContainer,
            )}

            {open && ReactDOM.createPortal(
                <div
                    ref={panelRef}
                    className="fixed w-[360px] max-h-[440px] flex flex-col rounded-lg border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#1e1e1e] shadow-lg z-[10002]"
                    style={{ top: panelPos.top, left: panelPos.left, maxHeight: panelPos.maxHeight, maxWidth: panelPos.maxWidth }}
                    data-testid="agent-provider-quota-panel"
                    data-placement={panelPlacement}
                    role="dialog"
                    aria-label="Agent provider quota details"
                >
                    <div className="flex items-center justify-between gap-3 px-3 py-2 border-b border-[#e0e0e0] dark:border-[#3c3c3c]">
                        <span className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc]">Provider quota</span>
                        <button
                            type="button"
                            className="inline-flex items-center gap-1 text-xs text-[#5b4bdb] hover:underline disabled:opacity-60 disabled:hover:no-underline"
                            onClick={() => void refreshQuota({ force: true })}
                            disabled={loading || refreshing}
                            data-testid="agent-provider-quota-refresh"
                        >
                            {refreshing ? <Spinner size="sm" /> : '↻'} Refresh now
                        </button>
                    </div>

                    <div className="flex-1 overflow-y-auto">
                        {loading && !quotaData ? (
                            <div className="py-8 text-center text-sm text-[#6e6e6e] dark:text-[#999]" data-testid="agent-provider-quota-loading">
                                Loading quota…
                            </div>
                        ) : error && !quotaData ? (
                            <div className="px-3 py-4 text-sm text-[#cf222e] dark:text-[#ff938a]" data-testid="agent-provider-quota-error">
                                {error}
                            </div>
                        ) : quotaData && providerQuotas(quotaData).length > 0 ? (
                            providerQuotas(quotaData).map(renderProviderQuotaRow)
                        ) : (
                            <div className="py-8 text-center text-sm text-[#6e6e6e] dark:text-[#999]" data-testid="agent-provider-quota-empty">
                                No provider quota data
                            </div>
                        )}
                    </div>

                    {error && quotaData && (
                        <div className="px-3 py-2 border-t border-[#e0e0e0] dark:border-[#3c3c3c] text-xs text-[#cf222e] dark:text-[#ff938a]" data-testid="agent-provider-quota-refresh-error">
                            {error}
                        </div>
                    )}

                    <div className="flex items-center justify-between gap-3 px-3 py-2 border-t border-[#e0e0e0] dark:border-[#3c3c3c] text-xs">
                        <span className="text-[#6e6e6e] dark:text-[#999]" data-testid="agent-provider-quota-last-updated">
                            {formatLastUpdated(quotaData?.quotaUpdatedAt)}
                        </span>
                        <a
                            href="#admin/agents"
                            className="font-medium text-[#5b4bdb] hover:underline"
                            onClick={() => setOpen(false)}
                            data-testid="agent-provider-quota-admin-link"
                        >
                            Admin → AI Providers
                        </a>
                    </div>
                </div>,
                document.body,
            )}
        </div>
    );
}
