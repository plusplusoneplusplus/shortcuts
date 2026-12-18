/**
 * AccountMenu — the Projects look's sidebar footer.
 *
 * CoC has no user account, so the footer row stands for this machine: its
 * name (version in its tooltip), a connection dot and a ring for the tightest provider
 * quota. Clicking the row opens a menu
 * upward with one compact row per provider (details in tooltips), Settings
 * beside an icon theme switch. It brings back the
 * status cluster (quota, theme, connection) the classic look's dock shows. Admin
 * tools (Skills, Logs, Usage & Costs, ...) live in Settings' sidebar, and
 * switching back to the classic look is the "New look: Projects" setting there.
 *
 * `AccountMenuView` is pure (props only) so it can be tested without the app's
 * providers; `AccountMenu` wires it to them.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '../../ui';
import { useApp } from '../../contexts/AppContext';
import { useTheme, type Theme } from '../../layout/ThemeProvider';
import { wsStatusConfig } from '../../layout/StatusActions';
import type { WsStatus } from '../../hooks/useWebSocket';
import { useAgentProvidersQuota } from '../../shared/useAgentProvidersQuota';
import { PROVIDER_LABELS, formatResetDate, renderQuotaPie } from '../../shared/AgentProviderQuotaIndicator';
import {
    formatQuotaTypeLabel,
    getMostConstrainedProviderQuota,
    getQuotaPercent,
    getTightestFiniteQuotaType,
    getUnlimitedQuotaTypes,
    providerQuotas,
    type ProviderQuotaList,
} from '../../shared/quotaUtils';
import { useRunningVersion } from '../../hooks/useRunningVersion';
import { getHostname } from '../../utils/config';

/** One provider's line in the menu's Usage section. */
export interface UsageRow {
    id: string;
    label: string;
    /** Remaining percent of the tightest finite window; null when unlimited or unknown. */
    remainingPercent: number | null;
    /** e.g. "5h · Reset 2026-12-12 14:00 · 2h 10m left", "Unlimited", or the error. */
    detail: string;
    /** Short reason shown in place of usage when the lookup failed ("Not signed in", "Unavailable"). */
    error?: string;
}

const AUTH_ERROR = /sign(ed)? ?in|log(ged)? ?in|auth|credential|token|401|403|forbidden/i;

/** The readable part of a quota error for the tooltip: first line and sentence, without bracketed diagnostics. */
export function usageErrorDetail(message: string): string {
    const firstLine = message.replace(/\s*\[[^\]]*\]/g, '').split(/\r?\n/)[0].trim();
    const sentence = firstLine.match(/^.*?[.!?](?=\s|$)/);
    return (sentence ? sentence[0] : firstLine) || message.trim();
}

/** A quota error as a short reason the user can act on; the full message stays in the tooltip. */
export function usageErrorReason(message: string): string {
    return AUTH_ERROR.test(message) ? 'Not signed in' : 'Unavailable';
}

/**
 * Turn the quota response into one row per provider (pure, for tests). A
 * provider that reports no usage at all is left out; Usage details lists it.
 */
export function buildUsageRows(quota: ProviderQuotaList | null, now: number = Date.now()): UsageRow[] {
    if (!quota) return [];
    return providerQuotas(quota).flatMap(({ id, quota: { snapshots, error } }): UsageRow[] => {
        const label = PROVIDER_LABELS[id] ?? id;
        if (error) return [{ id, label, remainingPercent: null, detail: usageErrorDetail(error), error: usageErrorReason(error) }];
        const tightest = getTightestFiniteQuotaType(snapshots);
        if (tightest) {
            return [{
                id,
                label,
                remainingPercent: getQuotaPercent(tightest.remainingPercentage),
                detail: `${formatQuotaTypeLabel(tightest.type)} · ${formatResetDate(tightest.resetDate, now)}`,
            }];
        }
        if (getUnlimitedQuotaTypes(snapshots).length === 0) return [];
        return [{ id, label, remainingPercent: null, detail: 'Unlimited' }];
    });
}

function barColor(remaining: number): string {
    if (remaining < 25) return '#d1242f';
    if (remaining < 50) return '#bf8700';
    return '#1a7f37';
}

const ITEM_BASE = 'flex w-full items-center gap-2.5 rounded-md px-2 py-1 text-left text-[13px] hover:bg-[#e8e8e8] dark:hover:bg-[#2a2d2e]';
const ITEM = `${ITEM_BASE} text-[#1e1e1e] dark:text-[#cccccc]`;
const SEP = 'my-0.5 h-px bg-[#e0e0e0] dark:bg-[#3c3c3c]';
const MENU = 'rounded-[10px] border border-[#d0d0d0] bg-white p-1 shadow-xl dark:border-[#3c3c3c] dark:bg-[#252526]';
const SVG = { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
const SunIcon = () => (
    <svg {...SVG}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" /></svg>
);
const MoonIcon = () => <svg {...SVG}><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" /></svg>;
const MonitorIcon = () => <svg {...SVG}><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8M12 17v4" /></svg>;
/** Icon-only so the switch fits a narrow sidebar; the label is the tooltip. */
const THEMES: { id: Theme; label: string; Icon: () => JSX.Element }[] = [
    { id: 'light', label: 'Light', Icon: SunIcon },
    { id: 'dark', label: 'Dark', Icon: MoonIcon },
    { id: 'auto', label: 'System', Icon: MonitorIcon },
];

export interface AccountMenuViewProps {
    machineName: string;
    version: string | null;
    commit?: string | null;
    versionError?: string | null;
    desktopVersion?: string | null;
    desktopVersionError?: string | null;
    wsStatus: WsStatus;
    quota: ProviderQuotaList | null;
    quotaLoading?: boolean;
    theme: Theme;
    onSelectTheme: (theme: Theme) => void;
    onOpenSettings: () => void;
    /** Go to a hash route (usage details). */
    onNavigate: (hash: string) => void;
}

export function AccountMenuView(props: AccountMenuViewProps) {
    const { machineName, version, commit, versionError, desktopVersion, desktopVersionError, wsStatus, quota, quotaLoading, theme, onSelectTheme, onOpenSettings, onNavigate } = props;
    const [open, setOpen] = useState(false);
    const rootRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!open) return;
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
        const onDown = (e: MouseEvent) => { if (!rootRef.current?.contains(e.target as Node)) setOpen(false); };
        document.addEventListener('keydown', onKey);
        document.addEventListener('mousedown', onDown);
        return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDown); };
    }, [open]);

    const ws = wsStatusConfig[wsStatus];
    const rows = useMemo(() => buildUsageRows(quota), [quota]);
    const constrained = useMemo(() => getMostConstrainedProviderQuota(quota, providerQuotas(quota).map(p => p.id)), [quota]);
    const ringTitle = constrained
        ? `${PROVIDER_LABELS[constrained.provider.id] ?? constrained.provider.id} ${formatQuotaTypeLabel(constrained.quotaType.type)}: ${constrained.remainingPercent}% left`
        : 'Provider quota';
    const initial = (machineName.trim()[0] ?? 'C').toUpperCase();
    const versionLabel = version ? `CoC server v${version}` : versionError ? 'Server version unavailable' : 'CoC server';
    const versionTitle = [commit ? `${versionLabel} (${commit.slice(0, 7)})` : versionLabel,
        desktopVersion ? `Desktop app v${desktopVersion}` : desktopVersionError ? 'Desktop app version unavailable' : null].filter(Boolean).join(' · ');
    const act = (fn: () => void) => () => { setOpen(false); fn(); };

    return (
        <div ref={rootRef} className="relative flex flex-none items-center gap-1 border-t border-[#e0e0e0] p-1.5 dark:border-[#2b2b2b]" data-testid="projects-account">
            {open && (
                <div role="menu" aria-label="Machine menu" data-testid="projects-account-menu"
                    className={cn(MENU, 'absolute bottom-full left-1.5 right-1.5 z-[1001] mb-1 max-h-[80vh] overflow-y-auto')}>
                    <div className="flex items-center gap-1.5 px-2 py-1">
                        <span className="min-w-0 truncate text-[13px] font-semibold">{machineName}</span>
                        <span className="ml-auto inline-flex flex-none items-center gap-1 text-[11px] text-[#656d76] dark:text-[#999]" title={ws.label}
                            aria-label={ws.label} data-testid="projects-account-ws">
                            <span className={cn('inline-block h-2 w-2 rounded-full', ws.color, ws.pulse && 'animate-pulse')} aria-hidden="true" />
                            {wsStatus !== 'open' && ws.label}
                        </span>
                    </div>
                    <div className="px-2 py-0.5 text-[11px] text-[#8a8a8a]" title={versionError ?? versionTitle}
                        data-testid="projects-account-version">{version ? `Server v${version}` : versionError ? 'Version unavailable' : 'CoC'}</div>
                    {desktopVersion && <div className="px-2 py-0.5 text-[11px] text-[#8a8a8a]" data-testid="projects-account-desktop-version">Desktop app v{desktopVersion}</div>}
                    {desktopVersionError && <div className="px-2 py-0.5 text-[11px] text-[#8a8a8a]" title={desktopVersionError}>Desktop app version unavailable</div>}
                    <div className={SEP} />
                    <div className="flex items-center px-2 pt-0.5 text-[11px] font-medium text-[#616161] dark:text-[#a0a0a0]">
                        Usage
                        <button type="button" role="menuitem" className="ml-auto rounded px-1 font-normal text-[#8a8a8a] hover:bg-[#e8e8e8] hover:text-[#1e1e1e] dark:hover:bg-[#2a2d2e] dark:hover:text-[#cccccc]"
                            data-testid="projects-account-usage-details" title="Usage details" onClick={act(() => onNavigate('#admin/agents'))}>
                            Details ›
                        </button>
                    </div>
                    <div className="pb-0.5" data-testid="projects-account-usage">
                        {rows.length === 0 && (
                            <div className="px-2 py-0.5 text-[12px] text-[#8a8a8a]">{quotaLoading ? 'Loading quota…' : 'No provider quota data'}</div>
                        )}
                        {rows.map(row => {
                            const pct = row.remainingPercent;
                            const dim = pct === null;
                            const content = (
                                <>
                                    <span className="w-14 flex-none truncate">{row.label}</span>
                                    {pct !== null
                                        ? (
                                            <span className="h-[3px] min-w-0 flex-1 overflow-hidden rounded-full bg-[#e5e5e5] dark:bg-[#3c3c3c]">
                                                <i className="block h-full rounded-full" style={{ width: `${pct}%`, background: barColor(pct) }} data-testid="projects-account-usage-bar" />
                                            </span>
                                        )
                                        : <span className="flex-1" />}
                                    <span className="flex-none text-right text-[11px] tabular-nums text-[#8a8a8a]">
                                        {pct !== null ? `${pct}% left` : row.error ? `${row.error} ›` : row.detail}
                                    </span>
                                </>
                            );
                            const rowClass = cn('flex h-[22px] w-full items-center gap-2 px-2 text-left text-[12px]', dim && 'text-[#8a8a8a]');
                            const title = pct !== null ? `${pct}% left · ${row.detail}` : row.detail;
                            return row.error
                                ? (
                                    <button key={row.id} type="button" role="menuitem" title={title}
                                        className={cn(rowClass, 'rounded-md hover:bg-[#e8e8e8] dark:hover:bg-[#2a2d2e]')}
                                        data-testid="projects-account-usage-row" data-provider={row.id} onClick={act(() => onNavigate('#admin/agents'))}>
                                        {content}
                                    </button>
                                )
                                : (
                                    <div key={row.id} title={title} className={rowClass}
                                        data-testid="projects-account-usage-row" data-provider={row.id}>
                                        {content}
                                    </div>
                                );
                        })}
                    </div>
                    <div className={SEP} />
                    <div className="flex items-center gap-1">
                        <button type="button" role="menuitem" className={cn(ITEM, 'min-w-0 flex-1')} data-testid="projects-settings" onClick={act(onOpenSettings)}>
                            <span aria-hidden="true" className="w-4 text-center">{'⚙\uFE0E'}</span>Settings
                        </button>
                        <span className="mr-1 flex flex-none overflow-hidden rounded-md border border-[#d0d0d0] dark:border-[#3c3c3c]" role="group" aria-label="Theme">
                            {THEMES.map(t => (
                                <button key={t.id} type="button" aria-pressed={theme === t.id} aria-label={t.label} title={t.label} data-testid={`projects-account-theme-${t.id}`}
                                    onClick={() => onSelectTheme(t.id)}
                                    className={cn('flex h-[22px] w-[22px] items-center justify-center', theme === t.id ? 'bg-[#e4e4e4] text-[#1e1e1e] dark:bg-[#37373d] dark:text-white' : 'text-[#8a8a8a] hover:bg-[#f0f0f0] dark:hover:bg-[#2a2d2e]')}>
                                    <t.Icon />
                                </button>
                            ))}
                        </span>
                    </div>
                </div>
            )}
            <button type="button" aria-haspopup="menu" aria-expanded={open} data-testid="projects-account-toggle"
                title={`${machineName} · ${versionTitle} · ${ws.label}`}
                onClick={() => setOpen(o => !o)}
                className={cn('flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-[#e8e8e8] dark:hover:bg-[#2a2d2e]', open && 'bg-[#e4e4e4] dark:bg-[#2a2d2e]')}>
                <span className="relative flex h-[22px] w-[22px] flex-none items-center justify-center rounded-full bg-[#4a3bcc] text-[11px] font-semibold text-white" aria-hidden="true">
                    {initial}
                    <span className={cn('absolute -bottom-px -right-px h-[8px] w-[8px] rounded-full border-2 border-[#f3f3f3] dark:border-[#181818]', ws.color)} data-testid="projects-account-dot" />
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold" data-testid="projects-account-name">{machineName}</span>
                <span title={ringTitle} data-testid="projects-account-ring" className="flex-none">
                    {renderQuotaPie({ usedPercent: constrained?.usedPercent ?? 0, remainingPercent: constrained?.remainingPercent ?? null, testId: 'projects-account-gauge' })}
                </span>
                <span aria-hidden="true" className="flex-none text-[11px] text-[#8a8a8a]">{open ? '⌃' : '⌄'}</span>
            </button>
        </div>
    );
}

/** The footer wired to the app: machine, version, connection, quota, theme. */
export function AccountMenu({ onOpenSettings }: { onOpenSettings: () => void }) {
    const { state } = useApp();
    const { theme, selectTheme } = useTheme();
    const { quotaData, loading } = useAgentProvidersQuota();
    const { versionInfo, versionError, desktopVersion, desktopVersionError } = useRunningVersion(undefined, state.wsStatus);

    return (
        <AccountMenuView
            machineName={getHostname() || 'This machine'}
            version={versionInfo?.version ?? null}
            commit={versionInfo?.commit ?? null}
            versionError={versionError}
            desktopVersion={desktopVersion}
            desktopVersionError={desktopVersionError}
            wsStatus={state.wsStatus ?? 'closed'}
            quota={quotaData}
            quotaLoading={loading}
            theme={theme}
            onSelectTheme={selectTheme}
            onOpenSettings={onOpenSettings}
            onNavigate={hash => { window.location.hash = hash; }}
        />
    );
}
