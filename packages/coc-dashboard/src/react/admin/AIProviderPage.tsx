/** AIProviderPage — what new chats use, and one row per AI provider. Every change saves at once. */
import { useState, type ReactNode } from 'react';
import { Spinner } from '../ui';
import type { AdminConcreteAgentProvider, AutoProviderRuleDecision } from '@plusplusoneplusplus/coc-shared/coc';
import { ADMIN_SETTING_DEFINITIONS, resolveAutoAgentProvider, validateAdminSettingValue } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProviderQuota, QuotaSnapshot } from '@plusplusoneplusplus/coc-api';
import { formatResetDate } from '../shared/AgentProviderQuotaIndicator';
import {
    formatQuotaTypeLabel,
    getFiniteQuotaTypes,
    getQuotaPercent,
    getQuotaRiskClasses,
    getTightestFiniteQuotaType,
    providerQuotas,
} from '../shared/quotaUtils';
import { PROVIDER_LABELS, ProviderAvatar } from '../shared/providerVisuals';
import { AdminSeg, AdminToggle } from './adminControls';
import { useAdminDirtyGuard } from './adminTarget';
import { PROVIDER_IDS, parsePercentInput, routerQuotaInput, type NormalizedAutoProviderRoutingConfig } from './autoRoutingConfig';
import { modelsSettingsHash, openConfiguration } from './openConfiguration';
import type { AdminProviderSettings } from './useAdminProviderSettings';
import { useAdminSaveShortcut } from './useAdminSaveShortcut';
import { tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';

type Provider = AdminConcreteAgentProvider;
type AutoRule = NormalizedAutoProviderRoutingConfig['rules'][number];

const FREEHAND_INSTALL = 'uv tool install freehand-ai';

type ProxiedProvider = 'claude' | 'codex';

const PROXY_SETTINGS = {
    claude: { field: 'claudeBaseUrl', definition: ADMIN_SETTING_DEFINITIONS.find(def => def.key === 'claude.baseUrl')! },
    codex: { field: 'codexBaseUrl', definition: ADMIN_SETTING_DEFINITIONS.find(def => def.key === 'codex.baseUrl')! },
} as const;

// ── What new chats use ──────────────────────────────────────────────────────

/** A percent box that commits on blur or Enter, so typing "35" doesn't save "3". */
function PercentInput({ value, onCommit, label, testId }: { value: number; onCommit: (value: number) => void; label: string; testId: string }) {
    const [draft, setDraft] = useState<string | null>(null);
    const commit = () => {
        if (draft === null) return;
        const next = parsePercentInput(draft, value);
        setDraft(null);
        if (next !== value) onCommit(next);
    };
    return (
        <input
            type="number" min={0} max={100} step={1} inputMode="numeric"
            className="ar-input aip-percent"
            aria-label={label}
            value={draft ?? value}
            onChange={event => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={event => { if (event.key === 'Enter') commit(); }}
            data-testid={testId}
        />
    );
}

/** Why Automatic passes over a provider, short enough for one line of its row. */
function skipReason(decision: AutoProviderRuleDecision): string {
    if (!decision.providerAvailable) return tr('admin.notAvailable');
    if (decision.normalThreshold.status === 'missing') return tr('admin.usageNotReported');
    const weekly = decision.weeklyGuard.status === 'failed' && decision.normalThreshold.status !== 'failed';
    const check = weekly ? decision.weeklyGuard : decision.normalThreshold;
    return weekly ? tr('admin.remainingPercentLeftThisWeek', { remainingPercent: check.remainingPercent }) : tr('admin.remainingPercentLeft', { remainingPercent: check.remainingPercent });
}

function AutoRouting({ providers }: { providers: AdminProviderSettings }) {
    const { settings, update, availability, quotaData } = providers;
    const { autoConfig, enabled } = settings;
    const [showMore, setShowMore] = useState(false);
    const isOn = (id: Provider) => id === 'copilot' || enabled[id];

    const preview = resolveAutoAgentProvider(autoConfig, {
        providerAvailability: Object.fromEntries(PROVIDER_IDS.map(id => [id, id === 'copilot'
            ? { enabled: true, available: true }
            : { enabled: enabled[id], available: availability[id]?.available ?? false, error: availability[id]?.error }])),
        quotaData: quotaData ? routerQuotaInput(quotaData) : null,
    });

    const setRules = (rules: AutoRule[]) => void update({ autoConfig: { ...autoConfig, rules } });
    const editRule = (index: number, patch: Partial<AutoRule>) =>
        setRules(autoConfig.rules.map((rule, i) => i === index ? { ...rule, ...patch } : rule));
    const moveRule = (index: number, by: -1 | 1) => {
        const rules = [...autoConfig.rules];
        [rules[index], rules[index + by]] = [rules[index + by], rules[index]];
        setRules(rules);
    };

    return (
        <div className="aip-auto" data-testid="auto-provider-routing">
            <p data-testid="auto-provider-preview">
                {tr('admin.usesTheFirstProviderBelowWith')}
                {preview.provider && <>{' '}<Tr k="admin.rightNowThatsProviderLabels" vars={{ provider: PROVIDER_LABELS[preview.provider] }} tags={{ b: <strong /> }} /></>}
            </p>
            <ol className="aip-order-list">
                {autoConfig.rules.map((rule, index) => {
                    const { provider } = rule;
                    const name = PROVIDER_LABELS[provider];
                    const decision = preview.decisions.find(item => item.provider === provider);
                    const skipped = !isOn(provider) ? tr('admin.turnedOffBelow')
                        : !rule.enabled ? tr('admin.notIncluded')
                            : decision && !decision.eligible ? skipReason(decision) : null;
                    return (
                        <li key={provider} className="aip-order" data-testid={`auto-provider-rule-${provider}`}>
                            <div className="aip-order-main">
                                <span className="aip-order-n">{index + 1}</span>
                                <ProviderAvatar provider={provider} />
                                <div className="aip-row-main">
                                    <div className="aip-provider-main">{name}</div>
                                    {skipped && <div className="aip-provider-meta" data-testid={`auto-provider-skipped-${provider}`}>{skipped}</div>}
                                </div>
                                <label className="aip-inline">
                                    {tr('admin.skipWhenUnder')}
                                    <PercentInput
                                        value={rule.minimumRemainingPercent}
                                        onCommit={value => editRule(index, { minimumRemainingPercent: value })}
                                        label={tr('admin.skipNameWhenUnderThisPercent', { name })}
                                        testId={`auto-provider-threshold-${provider}`}
                                    />
                                    {tr('admin.left')}
                                </label>
                                <span className="aip-order-move">
                                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" aria-label={tr('admin.moveNameUp', { name })}
                                        disabled={index === 0} onClick={() => moveRule(index, -1)} data-testid={`auto-provider-move-up-${provider}`}>↑</button>
                                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" aria-label={tr('admin.moveNameDown', { name })}
                                        disabled={index === autoConfig.rules.length - 1} onClick={() => moveRule(index, 1)} data-testid={`auto-provider-move-down-${provider}`}>↓</button>
                                </span>
                            </div>
                            {showMore && (
                                <div className="aip-order-more" data-testid={`auto-provider-more-${provider}`}>
                                    <span className="aip-inline">
                                        {tr('admin.include')}
                                        <AdminToggle checked={rule.enabled} onChange={on => editRule(index, { enabled: on })}
                                            aria-label={tr('admin.includeNameInAutomatic', { name })} data-testid={`auto-provider-rule-enabled-${provider}`} />
                                    </span>
                                    <span className="aip-inline">
                                        {tr('admin.alsoSkipWhenTheWeekIs')}
                                        <PercentInput
                                            value={rule.weeklyGuard.minimumRemainingPercent}
                                            onCommit={value => editRule(index, { weeklyGuard: { ...rule.weeklyGuard, minimumRemainingPercent: value } })}
                                            label={tr('admin.skipNameWhenTheWeekIs', { name })}
                                            testId={`auto-provider-weekly-threshold-${provider}`}
                                        />
                                        {tr('admin.left')}
                                        <AdminToggle checked={rule.weeklyGuard.enabled}
                                            onChange={on => editRule(index, { weeklyGuard: { ...rule.weeklyGuard, enabled: on } })}
                                            aria-label={tr('admin.useTheWeeklyLimitForName', { name })} data-testid={`auto-provider-weekly-enabled-${provider}`} />
                                    </span>
                                </div>
                            )}
                        </li>
                    );
                })}
            </ol>
            <div className="aip-auto-foot">
                <label className="aip-inline">
                    {tr('admin.ifNoneQualifyUse')}
                    <select
                        className="ar-select"
                        value={autoConfig.fallbackProvider}
                        onChange={event => void update({ autoConfig: { ...autoConfig, fallbackProvider: event.target.value as Provider } })}
                        data-testid="auto-provider-fallback"
                    >
                        {PROVIDER_IDS.filter(id => isOn(id) || id === autoConfig.fallbackProvider)
                            .map(id => <option key={id} value={id}>{PROVIDER_LABELS[id]}</option>)}
                    </select>
                </label>
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" aria-expanded={showMore}
                    onClick={() => setShowMore(on => !on)} data-testid="auto-provider-more-toggle">
                    {showMore ? tr('admin.fewerOptions') : tr('admin.moreOptions')}
                </button>
            </div>
        </div>
    );
}

function NewChatsCard({ providers }: { providers: AdminProviderSettings }) {
    const { settings, update, restartPending } = providers;
    const { autoRouting, defaultProvider, enabled } = settings;
    const choices = PROVIDER_IDS.filter(id => id === 'copilot' || enabled[id] || id === defaultProvider);
    const choice = (id: Provider | 'auto', label: string, icon: ReactNode, on: boolean, choose: () => void) => (
        <button key={id} type="button" role="radio" aria-checked={on} className={`aip-pick${on ? ' is-on' : ''}`}
            onClick={() => { if (!on) choose(); }} data-testid={`select-default-provider-${id}`}>
            {icon}{label}
        </button>
    );
    return (
        <section className="ar-card aip-card" aria-labelledby="aip-new-chats" data-testid="settings-default-provider">
            <h3 className="aip-panel-title" id="aip-new-chats">{tr('admin.newChatsUse')}</h3>
            <div className="aip-picks" role="radiogroup" aria-labelledby="aip-new-chats">
                {choice('auto', tr('admin.automaticRouting'), <span className="aip-avatar aip-avatar-auto" aria-hidden="true">✦</span>, autoRouting, () => void update({ autoRouting: true }))}
                {choices.map(id => choice(id, PROVIDER_LABELS[id], <ProviderAvatar provider={id} />, !autoRouting && defaultProvider === id,
                    () => void update({ autoRouting: false, defaultProvider: id })))}
            </div>
            {restartPending && (
                <p className="aip-note" data-testid="aip-restart-note">{tr('admin.newChatsAlreadyUseThisBackground')}</p>
            )}
            {autoRouting && <AutoRouting providers={providers} />}
        </section>
    );
}

// ── Provider rows ───────────────────────────────────────────────────────────

/** Claude and Codex have separate limits that both matter; the others show their tightest one. */
function shownQuotas(provider: Provider, quota: ProviderQuota | undefined): QuotaSnapshot[] {
    const finite = getFiniteQuotaTypes(quota?.snapshots);
    if (provider === 'claude' || provider === 'codex') return finite;
    const tightest = getTightestFiniteQuotaType(finite);
    return tightest ? [tightest] : [];
}

function UsageBars({ quotas }: { quotas: QuotaSnapshot[] }) {
    return (
        <div className="aip-usage">
            {quotas.slice(0, 2).map((quota, index) => {
                const label = formatQuotaTypeLabel(quota.type);
                const left = getQuotaPercent(quota.remainingPercentage);
                return (
                    <span key={`${quota.type}-${index}`} className="aip-usage-item" title={tr('admin.labelLeftLeft', { label, left })}>
                        {label}
                        <span className={`aip-bar ${getQuotaRiskClasses(left).barClass}`}><span style={{ width: `${left}%` }} /></span>
                        <strong>{left}%</strong>
                    </span>
                );
            })}
        </div>
    );
}

function UsageDetails({ quota, quotas }: { quota: ProviderQuota | undefined; quotas: QuotaSnapshot[] }) {
    if (quota?.error) return <span className="aip-provider-meta">{quota.error}</span>;
    if (quotas.length === 0) return <span className="aip-provider-meta">{quota?.snapshots.length ? tr('admin.unlimited') : tr('admin.notReported')}</span>;
    return (
        <ul className="aip-usage-details">
            {quotas.map((item, index) => (
                <li key={`${item.type}-${index}`}>
                    <strong>{formatQuotaTypeLabel(item.type)}</strong>
                    {` ${tr('admin.remainingPercentageLeft', { remainingPercentage: getQuotaPercent(item.remainingPercentage) })}`}
                    <span className="aip-provider-meta">
                        {` ${tr('admin.usedRequestsOfEntitlementRequestsUsed', { usedRequests: item.usedRequests, entitlementRequests: item.entitlementRequests })}`}
                        {item.resetDate && ` · ${formatResetDate(item.resetDate)}`}
                        {item.usageAllowedWithExhaustedQuota && ` · ${item.overage > 0 ? tr('admin.overageAllowedCount', { overage: item.overage }) : tr('admin.overageAllowed')}`}
                    </span>
                </li>
            ))}
        </ul>
    );
}

interface RowStatus { tone: 'ok' | 'off' | 'warn'; text: string; detail?: string }

function rowStatus(id: Provider, { settings, availability, installStatuses, installErrors }: AdminProviderSettings): RowStatus {
    if (id === 'copilot') return { tone: 'ok', text: tr('admin.ready') };
    const install = installStatuses[id];
    const state = availability[id];
    if (install === 'installing') return { tone: 'off', text: tr('admin.installing') };
    if (install === 'install-failed') return { tone: 'warn', text: tr('admin.installFailed'), detail: installErrors[id] };
    if (install === 'not-installed') return { tone: 'off', text: tr('admin.notInstalled') };
    if (!settings.enabled[id]) return { tone: 'off', text: tr('common.off') };
    if (!state) return { tone: 'off', text: tr('admin.checking') };
    if (!state.available) return { tone: 'warn', text: tr('admin.notReady'), detail: state.error };
    return { tone: 'ok', text: (id === 'claude' || id === 'codex') && settings[PROXY_SETTINGS[id].field] ? tr('admin.readyThroughAProxy') : tr('admin.ready') };
}

function Field({ label, children }: { label: string; children: ReactNode }) {
    return <div className="aip-setting"><div className="aip-setting-label">{label}</div><div className="aip-setting-value">{children}</div></div>;
}

interface ProxyDraft { on: boolean; url: string }

/** A provider's proxy address. It's typed, so it's the one setting here with a draft. Until it's edited, it follows the saved value. */
function useProxyAddress(id: ProxiedProvider, { settings, update, saving }: AdminProviderSettings) {
    const { field, definition } = PROXY_SETTINGS[id];
    const savedUrl = settings[field];
    const [edit, setDraft] = useState<ProxyDraft | null>(null);
    const draft = edit ?? { on: !!savedUrl, url: savedUrl ?? '' };
    const url = draft.url.trim();
    const dirty = draft.on && url !== '' && url !== savedUrl;
    const error = validateAdminSettingValue(definition, url);
    const save = async () => {
        if (!dirty || error) return;
        if (await update({ [field]: url })) setDraft(null);
    };
    const connectDirectly = () => {
        // Keep the address on screen state, so switching back doesn't mean typing it again.
        setDraft({ on: false, url: draft.url });
        if (savedUrl) void update({ [field]: '' }).then(saved => { if (!saved) setDraft(null); });
    };
    return { id, offered: savedUrl !== undefined, draft, setDraft, dirty, error, saving, save, connectDirectly };
}

function ProviderConnection({ proxy, onTest }: { proxy: ReturnType<typeof useProxyAddress>; onTest: (url: string) => Promise<string | null> }) {
    const { id, draft, setDraft, dirty, error, saving, save, connectDirectly } = proxy;
    const direct = id === 'claude' ? { value: 'anthropic', label: tr('admin.anthropic') } : { value: 'openai', label: tr('admin.openai') };
    const url = draft.url.trim();
    /** The last test, which only counts for the address it tried. `problem` is undefined while it runs. */
    const [test, setTest] = useState<{ url: string; problem?: string | null } | null>(null);
    const current = test?.url === url ? test : null;
    const testing = current !== null && current.problem === undefined;
    const runTest = async () => {
        setTest({ url });
        const problem = await onTest(url);
        setTest(latest => latest?.url === url ? { url, problem } : latest);
    };
    return (
        <Field label={tr('admin.connection')}>
            <AdminSeg
                aria-label={id === 'claude' ? tr('admin.claudeConnection') : tr('admin.codexConnection')}
                value={draft.on ? 'proxy' : direct.value}
                onChange={mode => mode === 'proxy' ? setDraft({ ...draft, on: true }) : connectDirectly()}
                options={[{ ...direct, testId: `${id}-connection-${direct.value}` }, { value: 'proxy', label: tr('admin.proxy'), testId: `${id}-connection-proxy` }]}
            />
            {draft.on && (
                <form className="aip-proxy" onSubmit={event => { event.preventDefault(); void save(); }}>
                    <input
                        type="url" className="ar-input" aria-label={tr('admin.proxyAddress')} placeholder="http://127.0.0.1:8080"
                        autoFocus={!draft.url} spellCheck={false} autoComplete="off"
                        value={draft.url} onChange={event => setDraft({ on: true, url: event.target.value })}
                        data-testid={`${id}-proxy-url`}
                    />
                    <button type="button" className="ar-btn ar-btn-secondary ar-btn-sm" disabled={!url || !!error || testing} onClick={() => void runTest()} data-testid={`${id}-proxy-test`}>
                        {testing && <Spinner size="sm" />}{tr('admin.test')}
                    </button>
                    <button type="submit" className="ar-btn ar-btn-primary ar-btn-sm" disabled={!dirty || !!error || saving} data-testid={`${id}-proxy-save`}>{tr('common.save')}</button>
                </form>
            )}
            {draft.on && error && <div className="aip-field-error" role="alert" data-testid={`${id}-proxy-error`}>{error}</div>}
            {draft.on && current && !testing && (
                <div className={current.problem ? 'aip-field-error' : 'aip-field-ok'} role="status" data-testid={`${id}-proxy-test-result`}>
                    {current.problem ?? tr('admin.theProxyAnswered')}
                </div>
            )}
        </Field>
    );
}

function ProviderRow({ id, providers, children }: { id: Provider; providers: AdminProviderSettings; children?: ReactNode }) {
    const { settings, setProviderEnabled, installStatuses, toolVersions, install, quotaData } = providers;
    const [open, setOpen] = useState(false);
    const name = PROVIDER_LABELS[id];
    const status = rowStatus(id, providers);
    const quota = providerQuotas(quotaData).find(entry => entry.id === id)?.quota;
    const quotas = shownQuotas(id, quota);
    const installStatus = installStatuses[id];
    const canInstall = (id === 'codex' || id === 'claude') && (installStatus === 'not-installed' || installStatus === 'install-failed');
    const showDetail = status.tone === 'warn' && status.detail;

    return (
        <div className="aip-row" data-testid={`provider-row-${id}`}>
            <div className="aip-row-head">
                <button type="button" className="aip-row-open" aria-expanded={open} onClick={() => setOpen(on => !on)} data-testid={`provider-open-${id}`}>
                    <span className={`aip-chevron${open ? ' is-open' : ''}`} aria-hidden="true">›</span>
                    <ProviderAvatar provider={id} />
                    <span className="aip-row-main">
                        <span className="aip-provider-main">
                            {name}
                            {toolVersions[id] && <span className="aip-provider-version" data-testid={`provider-version-${id}`}>{tr('admin.toolVersion', { version: toolVersions[id] })}</span>}
                        </span>
                        <span className={`aip-status is-${status.tone}`} data-testid={`provider-status-${id}`}><i aria-hidden="true" />{status.text}</span>
                    </span>
                </button>
                <UsageBars quotas={quotas} />
                <div className="aip-row-action">
                    {id === 'copilot' ? <span className="aip-provider-meta">{tr('admin.alwaysOn')}</span>
                        : installStatus === 'installing' ? <Spinner size="sm" />
                            : canInstall ? (<>
                                <span className="aip-provider-meta" data-testid={`install-note-${id}`}>{tr('admin.installsShippedVersion')}</span>
                                <button type="button" className="ar-btn ar-btn-secondary ar-btn-sm" onClick={() => void install(id as 'codex' | 'claude')} data-testid={`btn-install-${id}`}>
                                    {installStatus === 'install-failed' ? tr('admin.tryAgain') : tr('admin.install')}
                                </button>
                            </>) : (
                                <AdminToggle checked={settings.enabled[id]} onChange={on => void setProviderEnabled(id, on)}
                                    aria-label={tr('admin.useName', { name })} data-testid={`toggle-${id}-enabled`} />
                            )}
                </div>
            </div>
            {showDetail && <div className="aip-row-problem" data-testid={`provider-problem-${id}`}>{status.detail}</div>}
            {open && (
                <div className="aip-row-body">
                    {children}
                    {id === 'freehand' && <Field label={tr('admin.install')}><code className="aip-mono">{FREEHAND_INSTALL}</code></Field>}
                    <Field label={tr('admin.usage')}><UsageDetails quota={quota} quotas={quotas} /></Field>
                    <Field label={tr('admin.models')}>
                        <button type="button" className="aip-link" onClick={() => openConfiguration(modelsSettingsHash(id))} data-testid={`provider-models-${id}`}>
                            {tr('admin.chooseModelsAndEffortLevels')}
                        </button>
                    </Field>
                </div>
            )}
        </div>
    );
}

export function AIProviderPage({ providers }: { providers: AdminProviderSettings }) {
    const { saving, quotaLoading, quotaError, refresh, testProxy } = providers;
    const proxies = { claude: useProxyAddress('claude', providers), codex: useProxyAddress('codex', providers) };
    useAdminDirtyGuard('claude-proxy', { label: tr('admin.claudeProxyAddress'), dirty: proxies.claude.dirty, saving, save: proxies.claude.save });
    useAdminDirtyGuard('codex-proxy', { label: tr('admin.codexProxyAddress'), dirty: proxies.codex.dirty, saving, save: proxies.codex.save });
    useAdminSaveShortcut(true, Object.values(proxies).map(({ dirty, save }) => ({ dirty, saving, onSave: save })));

    return (
        <div className="aip-page" data-testid="ai-provider-page">
            <NewChatsCard providers={providers} />
            <section className="ar-card" aria-labelledby="aip-providers">
                <header className="aip-list-head">
                    <h3 className="aip-panel-title" id="aip-providers">{tr('admin.providers')}</h3>
                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={refresh} disabled={quotaLoading} data-testid="btn-refresh-quota">
                        {quotaLoading ? <Spinner size="sm" /> : '↻'}{' '}{tr('common.refresh')}
                    </button>
                </header>
                {quotaError && <div className="aip-error-banner" data-testid="quota-error-banner">{tr('admin.couldntLoadUsageQuotaError', { quotaError })}</div>}
                {PROVIDER_IDS.map(id => (
                    <ProviderRow key={id} id={id} providers={providers}>
                        {(id === 'claude' || id === 'codex') && proxies[id].offered && <ProviderConnection proxy={proxies[id]} onTest={testProxy} />}
                    </ProviderRow>
                ))}
            </section>
        </div>
    );
}
