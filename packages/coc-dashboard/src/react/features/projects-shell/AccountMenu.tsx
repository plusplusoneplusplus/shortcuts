/**
 * AccountMenu — the Projects look's sidebar footer.
 *
 * CoC has no user account, so the footer row stands for this machine: its
 * name, the CoC version, a connection dot and a ring for the tightest provider
 * quota, with the notification bell beside it. Clicking the row opens a menu
 * upward with per-provider usage, Settings, AI providers, a theme switch, the
 * admin tools and "Back to classic look". It brings back the status cluster
 * (quota, bell, theme, dev tools, connection) the classic look's dock shows.
 *
 * `AccountMenuView` is pure (props only) so it can be tested without the app's
 * providers; `AccountMenu` wires it to them.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentProvidersQuotaResponse } from '@plusplusoneplusplus/coc-client';
import { cn } from '../../ui';
import { useApp } from '../../contexts/AppContext';
import { useTheme, type Theme } from '../../layout/ThemeProvider';
import { wsStatusConfig } from '../../layout/StatusActions';
import type { WsStatus } from '../../hooks/useWebSocket';
import { NotificationBell } from '../../shared/NotificationBell';
import { useAgentProvidersQuota } from '../../shared/useAgentProvidersQuota';
import { PROVIDER_LABELS, formatResetDate, renderQuotaPie } from '../../shared/AgentProviderQuotaIndicator';
import {
    formatQuotaTypeLabel,
    getMostConstrainedProviderQuota,
    getQuotaPercent,
    getTightestFiniteQuotaType,
    getUnlimitedQuotaTypes,
} from '../../shared/quotaUtils';
import { ALL_TOOL_NAV_ITEMS } from '../../admin/adminNavigation';
import { DevToolsDialog } from '../dev-tools/DevToolsDialog';
import { getSpaCocClient } from '../../api/cocClient';
import { getHostname } from '../../utils/config';

/** One provider's line in the menu's Usage section. */
export interface UsageRow {
    id: string;
    label: string;
    /** Remaining percent of the tightest finite window; null when unlimited or unknown. */
    remainingPercent: number | null;
    /** e.g. "5h · Reset 2026-12-12 14:00 · 2h 10m left", "Unlimited", or the error. */
    detail: string;
    error?: boolean;
}

/** Turn the quota response into one row per provider (pure, for tests). */
export function buildUsageRows(quota: AgentProvidersQuotaResponse | null, now: number = Date.now()): UsageRow[] {
    if (!quota) return [];
    return quota.providers.map(provider => {
        const label = PROVIDER_LABELS[provider.id] ?? provider.id;
        if (provider.error) return { id: provider.id, label, remainingPercent: null, detail: provider.error, error: true };
        const tightest = getTightestFiniteQuotaType(provider.quotaTypes);
        if (tightest) {
            return {
                id: provider.id,
                label,
                remainingPercent: getQuotaPercent(tightest.remainingPercentage),
                detail: `${formatQuotaTypeLabel(tightest.type)} · ${formatResetDate(tightest.resetDate, now)}`,
            };
        }
        const unlimited = getUnlimitedQuotaTypes(provider.quotaTypes).length > 0;
        return { id: provider.id, label, remainingPercent: null, detail: unlimited ? 'Unlimited' : 'No data' };
    });
}

function barColor(remaining: number): string {
    if (remaining < 25) return '#d1242f';
    if (remaining < 50) return '#bf8700';
    return '#1a7f37';
}

const ITEM_BASE = 'flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-[#e8e8e8] dark:hover:bg-[#2a2d2e]';
const ITEM = `${ITEM_BASE} text-[#1e1e1e] dark:text-[#cccccc]`;
const SEP = 'my-1 h-px bg-[#e0e0e0] dark:bg-[#3c3c3c]';
const MENU = 'rounded-[10px] border border-[#d0d0d0] bg-white p-1.5 shadow-xl dark:border-[#3c3c3c] dark:bg-[#252526]';
const THEMES: { id: Theme; label: string }[] = [{ id: 'light', label: 'Light' }, { id: 'dark', label: 'Dark' }, { id: 'auto', label: 'Auto' }];

export interface AccountMenuViewProps {
    machineName: string;
    version: string | null;
    commit?: string | null;
    wsStatus: WsStatus;
    quota: AgentProvidersQuotaResponse | null;
    quotaLoading?: boolean;
    theme: Theme;
    onSelectTheme: (theme: Theme) => void;
    onOpenSettings: () => void;
    /** Go to a hash route (admin tools, AI providers). */
    onNavigate: (hash: string) => void;
    onOpenDevTools: () => void;
    onClassicLook: () => void;
    /** The notification bell, rendered beside the row. */
    bell?: React.ReactNode;
}

export function AccountMenuView(props: AccountMenuViewProps) {
    const { machineName, version, commit, wsStatus, quota, quotaLoading, theme, onSelectTheme, onOpenSettings, onNavigate, onOpenDevTools, onClassicLook, bell } = props;
    const [open, setOpen] = useState(false);
    const [toolsOpen, setToolsOpen] = useState(false);
    const rootRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!open) { setToolsOpen(false); return; }
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
        const onDown = (e: MouseEvent) => { if (!rootRef.current?.contains(e.target as Node)) setOpen(false); };
        document.addEventListener('keydown', onKey);
        document.addEventListener('mousedown', onDown);
        return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDown); };
    }, [open]);

    const ws = wsStatusConfig[wsStatus];
    const rows = useMemo(() => buildUsageRows(quota), [quota]);
    const constrained = useMemo(() => getMostConstrainedProviderQuota(quota, quota?.providers.map(p => p.id)), [quota]);
    const ringTitle = constrained
        ? `${PROVIDER_LABELS[constrained.provider.id] ?? constrained.provider.id} ${formatQuotaTypeLabel(constrained.quotaType.type)}: ${constrained.remainingPercent}% left`
        : 'Provider quota';
    const initial = (machineName.trim()[0] ?? 'C').toUpperCase();
    const versionLabel = version ? `CoC v${version}` : 'CoC';
    const act = (fn: () => void) => () => { setOpen(false); fn(); };

    return (
        <div ref={rootRef} className="relative flex flex-none items-center gap-1 border-t border-[#e0e0e0] p-1.5 dark:border-[#2b2b2b]" data-testid="projects-account">
            {open && (
                <div role="menu" aria-label="Machine menu" data-testid="projects-account-menu"
                    className={cn(MENU, 'absolute bottom-full left-1.5 right-1.5 z-[1001] mb-1 max-h-[80vh] overflow-y-auto')}>
                    <div className="flex items-center justify-between gap-2 px-2 pb-2 pt-1.5">
                        <div className="min-w-0">
                            <div className="truncate text-[13px] font-semibold">{machineName}</div>
                            <div className="truncate text-[11px] text-[#8a8a8a]" title={commit ?? undefined}>
                                {versionLabel}{commit ? ` (${commit.slice(0, 7)})` : ''}
                            </div>
                        </div>
                        <span className="inline-flex flex-none items-center gap-1.5 rounded-full border border-[#d0d7de] px-2 py-0.5 text-[11px] text-[#656d76] dark:border-[#3c3c3c] dark:text-[#999]" data-testid="projects-account-ws">
                            <span className={cn('inline-block h-2 w-2 rounded-full', ws.color, ws.pulse && 'animate-pulse')} aria-hidden="true" />
                            {ws.label}
                        </span>
                    </div>
                    <div className={SEP} />
                    <div className="px-2 pb-0.5 pt-1 text-[11.5px] font-medium text-[#616161] dark:text-[#a0a0a0]">Usage</div>
                    <div data-testid="projects-account-usage">
                        {rows.length === 0 && (
                            <div className="px-2 py-1 text-[12px] text-[#8a8a8a]">{quotaLoading ? 'Loading quota…' : 'No provider quota data'}</div>
                        )}
                        {rows.map(row => (
                            <div key={row.id} className="px-2 py-1" data-testid="projects-account-usage-row" data-provider={row.id}>
                                <div className="flex items-center justify-between gap-2 text-[12px]">
                                    <span>{row.label}</span>
                                    {row.remainingPercent !== null && <span>{row.remainingPercent}% left</span>}
                                </div>
                                {row.remainingPercent !== null && (
                                    <div className="mt-1 h-1 overflow-hidden rounded-sm bg-[#e5e5e5] dark:bg-[#3c3c3c]">
                                        <i className="block h-full" style={{ width: `${100 - row.remainingPercent}%`, background: barColor(row.remainingPercent) }} />
                                    </div>
                                )}
                                <div className={cn('mt-0.5 truncate text-[10.5px]', row.error ? 'text-[#cf222e] dark:text-[#ff938a]' : 'text-[#8a8a8a]')}>{row.detail}</div>
                            </div>
                        ))}
                    </div>
                    <button type="button" role="menuitem" className={ITEM} data-testid="projects-account-usage-details" onClick={act(() => onNavigate('#admin/agents'))}>
                        <span aria-hidden="true" className="w-4 text-center">{'◔\uFE0E'}</span>Usage details<span className="ml-auto text-[#8a8a8a]">›</span>
                    </button>
                    <div className={SEP} />
                    <button type="button" role="menuitem" className={ITEM} data-testid="projects-settings" onClick={act(onOpenSettings)}>
                        <span aria-hidden="true" className="w-4 text-center">{'⚙\uFE0E'}</span>Settings
                    </button>
                    <button type="button" role="menuitem" className={ITEM} data-testid="projects-account-providers" onClick={act(() => onNavigate('#admin/agents'))}>
                        <span aria-hidden="true" className="w-4 text-center">{'✦\uFE0E'}</span>AI providers
                    </button>
                    <div className={cn(ITEM, 'hover:bg-transparent dark:hover:bg-transparent')}>
                        <span aria-hidden="true" className="w-4 text-center">{'◐\uFE0E'}</span>Theme
                        <span className="ml-auto flex overflow-hidden rounded-md border border-[#d0d0d0] text-[11px] dark:border-[#3c3c3c]" role="group" aria-label="Theme">
                            {THEMES.map(t => (
                                <button key={t.id} type="button" aria-pressed={theme === t.id} data-testid={`projects-account-theme-${t.id}`}
                                    onClick={() => onSelectTheme(t.id)}
                                    className={cn('px-2 py-0.5', theme === t.id ? 'bg-[#e4e4e4] font-semibold dark:bg-[#37373d] dark:text-white' : 'hover:bg-[#f0f0f0] dark:hover:bg-[#2a2d2e]')}>
                                    {t.label}
                                </button>
                            ))}
                        </span>
                    </div>
                    <button type="button" role="menuitem" aria-expanded={toolsOpen} className={ITEM} data-testid="projects-account-tools" onClick={() => setToolsOpen(o => !o)}>
                        <span aria-hidden="true" className="w-4 text-center">{'⚒\uFE0E'}</span>Tools<span className="ml-auto text-[#8a8a8a]">{toolsOpen ? '⌄' : '›'}</span>
                    </button>
                    {toolsOpen && (
                        <div className="ml-6" data-testid="projects-account-tools-list">
                            {ALL_TOOL_NAV_ITEMS.map(item => (
                                <button key={item.tab} type="button" role="menuitem" className={ITEM} data-testid={`projects-account-tool-${item.tab}`}
                                    onClick={act(() => onNavigate(`#${item.tab}`))}>{item.label}</button>
                            ))}
                            <button type="button" role="menuitem" className={ITEM} data-testid="projects-account-dev-tools" onClick={act(onOpenDevTools)}>Dev tools</button>
                        </div>
                    )}
                    <div className={SEP} />
                    <button type="button" role="menuitem" className={cn(ITEM_BASE, 'text-[#0078d4] dark:text-[#3794ff]')} data-testid="projects-classic-look" onClick={act(onClassicLook)}>
                        <span aria-hidden="true" className="w-4 text-center">{'↺\uFE0E'}</span>Back to classic look
                    </button>
                </div>
            )}
            <button type="button" aria-haspopup="menu" aria-expanded={open} data-testid="projects-account-toggle"
                title={`${machineName} · ${ws.label}`}
                onClick={() => setOpen(o => !o)}
                className={cn('flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[#e8e8e8] dark:hover:bg-[#2a2d2e]', open && 'bg-[#e4e4e4] dark:bg-[#2a2d2e]')}>
                <span className="relative flex h-[26px] w-[26px] flex-none items-center justify-center rounded-full bg-[#0e639c] text-[12px] font-semibold text-white" aria-hidden="true">
                    {initial}
                    <span className={cn('absolute -bottom-px -right-px h-[9px] w-[9px] rounded-full border-2 border-[#f3f3f3] dark:border-[#181818]', ws.color)} data-testid="projects-account-dot" />
                </span>
                <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-semibold" data-testid="projects-account-name">{machineName}</span>
                    <span className="block truncate text-[11px] text-[#8a8a8a]">{versionLabel} · {ws.label}</span>
                </span>
                <span title={ringTitle} data-testid="projects-account-ring" className="flex-none">
                    {renderQuotaPie({ usedPercent: constrained?.usedPercent ?? 0, remainingPercent: constrained?.remainingPercent ?? null, testId: 'projects-account-gauge' })}
                </span>
                <span aria-hidden="true" className="flex-none text-[11px] text-[#8a8a8a]">{open ? '⌃' : '⌄'}</span>
            </button>
            {bell}
        </div>
    );
}

/** The footer wired to the app: machine, version, connection, quota, theme. */
export function AccountMenu({ onOpenSettings, onClassicLook }: { onOpenSettings: () => void; onClassicLook: () => void }) {
    const { state } = useApp();
    const { theme, selectTheme } = useTheme();
    const { quotaData, loading } = useAgentProvidersQuota();
    const [devToolsOpen, setDevToolsOpen] = useState(false);
    const [versionInfo, setVersionInfo] = useState<{ version: string; commit: string } | null>(null);

    useEffect(() => {
        let cancelled = false;
        getSpaCocClient().admin.getVersion()
            .then(data => { if (!cancelled && data) setVersionInfo(data); })
            .catch(() => { });
        return () => { cancelled = true; };
    }, []);

    return (
        <>
            <AccountMenuView
                machineName={getHostname() || 'This machine'}
                version={versionInfo?.version ?? null}
                commit={versionInfo?.commit ?? null}
                wsStatus={state.wsStatus ?? 'closed'}
                quota={quotaData}
                quotaLoading={loading}
                theme={theme}
                onSelectTheme={selectTheme}
                onOpenSettings={onOpenSettings}
                onNavigate={hash => { window.location.hash = hash; }}
                onOpenDevTools={() => setDevToolsOpen(true)}
                onClassicLook={onClassicLook}
                bell={<NotificationBell placement="up" />}
            />
            <DevToolsDialog open={devToolsOpen} onClose={() => setDevToolsOpen(false)} />
        </>
    );
}
