/** ProviderModelsSection — provider-scoped model catalog and query UI. */
import React, { useState, useMemo } from 'react';
import { agentProvidersApi } from '../../api/agentProviders';
import { useProviderModelConfig, type ProviderModelInfo, type AgentProvider } from '../../hooks/useProviderModels';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { Spinner } from '../../ui';
import { useAdminServer } from '../../admin/adminTarget';
import { tr } from '../../../i18n';
import { copyText } from '../../utils/format';

type CapFilter = 'all' | 'vision' | 'reasoning' | 'enabled';
type ViewMode = 'catalog' | 'query';

interface QueryState {
    response: string;
    error: string;
    model?: string;
    sessionId?: string;
    durationMs?: number;
}

function fmt(n: number): string {
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(0) + 'M';
    if (n >= 1_000) return (n / 1_000).toFixed(0) + 'k';
    return String(n);
}

interface ProviderModelsSectionProps {
    provider: AgentProvider;
    available: boolean;
    unavailableMessage?: string;
    /** All providers to show in the toolbar tab bar. When set, renders provider-switching tabs. */
    allProviders?: AgentProvider[];
    onProviderChange?: (provider: AgentProvider) => void;
}

const PROVIDER_TAB_LABELS: Record<AgentProvider, string> = { copilot: 'Copilot', codex: 'Codex', claude: 'Claude', freehand: 'Freehand' };

export function ProviderModelsSection({ provider, available, unavailableMessage, allProviders, onProviderChange }: ProviderModelsSectionProps) {
    const adminServer = useAdminServer();
    const providerOwner = useMemo(() => adminServer.isRemote ? { baseUrl: adminServer.cacheScope, client: adminServer.client, target: { apiBase: adminServer.apiBase, fetch: adminServer.fetch } } : undefined, [adminServer]);
    const { models, loading, error, saving, reload, toggleModel, reasoningEfforts, setReasoningEffort } = useProviderModelConfig(provider, providerOwner);
    const [search, setSearch] = useState('');
    const [capFilter, setCapFilter] = useState<CapFilter>('all');
    const [viewMode, setViewMode] = useState<ViewMode>('catalog');
    const [queryModel, setQueryModel] = useState('');
    const [queryPrompt, setQueryPrompt] = useState('');
    const [queryRunning, setQueryRunning] = useState(false);
    const [queryState, setQueryState] = useState<QueryState>({ response: '', error: '' });

    const filtered = useMemo(() => {
        let list = models;
        if (search) {
            const q = search.toLowerCase();
            list = list.filter(m => m.id.toLowerCase().includes(q) || (m.name?.toLowerCase().includes(q)));
        }
        if (capFilter === 'vision') list = list.filter(m => m.capabilities?.supports?.vision);
        if (capFilter === 'reasoning') list = list.filter(m => m.capabilities?.supports?.reasoningEffort);
        if (capFilter === 'enabled') list = list.filter(m => m.enabled);
        return [...list].sort((a, b) => (b.enabled ? 1 : 0) - (a.enabled ? 1 : 0));
    }, [models, search, capFilter]);

    const enabledCount = useMemo(() => models.filter(m => m.enabled).length, [models]);
    const queryModels = useMemo(() => {
        const enabled = models.filter(m => m.enabled);
        return enabled.length > 0 ? enabled : models;
    }, [models]);
    const selectedQueryModel = queryModels.some(m => m.id === queryModel) ? queryModel : '';

    const handleRunQuery = async () => {
        const prompt = queryPrompt.trim();
        if (!prompt || queryRunning) return;
        setQueryRunning(true);
        setQueryState({ response: '', error: '' });
        try {
            const result = await agentProvidersApi(adminServer.client).queryModel(provider, {
                prompt,
                ...(selectedQueryModel ? { model: selectedQueryModel } : {}),
                timeoutMs: 60_000,
            });
            setQueryState({
                response: result.response ?? '',
                error: result.success ? '' : (result.error ?? tr('models.modelQueryFailed')),
                model: result.model,
                sessionId: result.sessionId,
                durationMs: result.durationMs,
            });
        } catch (err) {
            setQueryState({ response: '', error: getSpaCocClientErrorMessage(err, tr('models.modelQueryFailed')) });
        } finally {
            setQueryRunning(false);
        }
    };

    const providerLabel = PROVIDER_TAB_LABELS[provider];

    if (!available) {
        return (
            <section className="ar-card" data-testid="provider-models-unavailable">
                <header className="aip-panel-head">
                    <div>
                        <h3 className="aip-panel-title">{tr('models.providerLabelModels', { providerLabel })}</h3>
                        <p className="aip-panel-desc">
                            {unavailableMessage || tr('models.providerLabelIsNotAvailableSetIt', { providerLabel })}
                        </p>
                    </div>
                </header>
            </section>
        );
    }

    if (loading) {
        return (
            <section className="ar-card" data-testid="provider-models-loading">
                <header className="aip-panel-head">
                    <div>
                        <h3 className="aip-panel-title">{tr('models.modelCatalogAndQuery')}</h3>
                        <p className="aip-panel-desc">{tr('models.loadingProviderLabelModels', { providerLabel })}</p>
                    </div>
                </header>
                <div className="aip-empty"><Spinner size="sm" />{' '}{tr('models.loadingModels')}</div>
            </section>
        );
    }

    if (error) {
        return (
            <section className="ar-card" data-testid="provider-models-error">
                <header className="aip-panel-head">
                    <div>
                        <h3 className="aip-panel-title">{tr('models.modelCatalogAndQuery')}</h3>
                        <p className="aip-panel-desc">{tr('models.failedToLoadProviderLabelModelsError', { providerLabel, error })}</p>
                    </div>
                </header>
                <div className="aip-empty">
                    <button
                        type="button"
                        className="ar-btn ar-btn-secondary ar-btn-sm"
                        onClick={reload}
                        data-testid="provider-models-retry"
                    >
                        {tr('common.retry')}
                    </button>
                </div>
            </section>
        );
    }

    const handleCopyModelId = (modelId: string) => {
        try { copyText(modelId); } catch { /* clipboard unavailable */ }
    };

    return (
        <section className="ar-card" data-testid="provider-models-section" aria-labelledby="models-title">
            <header className="aip-panel-head">
                <div>
                    <h3 className="aip-panel-title" id="models-title">{tr('models.modelCatalogAndQuery')}</h3>
                    <p className="aip-panel-desc">{tr('models.aDenseWorkspaceForFilteringEnabled')}</p>
                </div>
                <span className="ar-badge" data-testid="provider-models-count">
                    {tr('models.countModels', { count: filtered.length })}
                </span>
            </header>

            <div className={`aip-toolbar ${allProviders ? 'aip-toolbar-5col' : ''}`} aria-label={tr('models.modelControls')}>
                {allProviders && onProviderChange && (
                    <div className="aip-seg" role="tablist" aria-label={tr('models.provider')}>
                        {allProviders.map(p => (
                            <button
                                key={p}
                                type="button"
                                className={provider === p ? 'is-active' : ''}
                                onClick={() => onProviderChange(p)}
                                role="tab"
                                aria-selected={provider === p}
                                data-testid={`provider-tab-${p}`}
                            >
                                {PROVIDER_TAB_LABELS[p]}
                            </button>
                        ))}
                    </div>
                )}
                <input
                    className="aip-search"
                    type="search"
                    placeholder={tr('models.searchModelsByNameOrId')}
                    aria-label={tr('models.searchModels')}
                    value={search}
                    onChange={e => setSearch(e.target.value)}
                    data-testid="provider-models-search"
                />
                <select
                    className="aip-select"
                    aria-label={tr('models.capabilityFilter')}
                    value={capFilter}
                    onChange={e => setCapFilter(e.target.value as CapFilter)}
                    data-testid="provider-models-filter"
                >
                    <option value="all">{tr('models.allCapabilities')}</option>
                    <option value="vision">{tr('models.vision')}</option>
                    <option value="reasoning">{tr('models.reasoning')}</option>
                    <option value="enabled">{tr('common.enabled')}</option>
                </select>
                <div className="aip-seg" role="tablist" aria-label={tr('models.modelView')}>
                    <button
                        type="button"
                        className={viewMode === 'catalog' ? 'is-active' : ''}
                        onClick={() => setViewMode('catalog')}
                        role="tab"
                        aria-selected={viewMode === 'catalog'}
                        data-testid="provider-models-tab-catalog"
                    >
                        {tr('models.catalog')}
                    </button>
                    <button
                        type="button"
                        className={viewMode === 'query' ? 'is-active' : ''}
                        onClick={() => setViewMode('query')}
                        role="tab"
                        aria-selected={viewMode === 'query'}
                        data-testid="provider-models-tab-query"
                    >
                        {tr('models.query')}
                    </button>
                </div>
            </div>

            {viewMode === 'catalog' ? (
                filtered.length === 0 ? (
                    <div className="aip-empty" data-testid="provider-models-empty">
                        {models.length === 0
                            ? tr('models.noModelsAvailableFromProviderLabel', { providerLabel })
                            : <>{tr('models.noModelsMatchTheCurrentFilter')}{' '}<button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => { setSearch(''); setCapFilter('all'); }}>{tr('common.clear')}</button></>
                        }
                    </div>
                ) : (
                    <div className="aip-model-table" data-testid="provider-models-grid">
                        <table aria-label={tr('models.providerModels')}>
                            <thead>
                                <tr>
                                    <th>{tr('common.model')}</th>
                                    <th>{tr('models.capabilities')}</th>
                                    <th>{tr('models.context')}</th>
                                    <th>{tr('models.reasoning')}</th>
                                    <th>{tr('common.enabled')}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {filtered.map(model => {
                                    const vision = model.capabilities?.supports?.vision;
                                    const reasoning = model.capabilities?.supports?.reasoningEffort;
                                    const ctx = model.capabilities?.limits?.max_context_window_tokens ?? model.tokenLimit;
                                    const supportedEfforts = model.supportedReasoningEfforts ?? [];
                                    const defaultEffort = model.defaultReasoningEffort;
                                    const activeEffort = reasoningEfforts[model.id] ?? defaultEffort;

                                    return (
                                        <tr key={model.id} data-testid="provider-model-card">
                                            <td>
                                                <div className="aip-model-name">
                                                    <button
                                                        type="button"
                                                        onClick={() => handleCopyModelId(model.id)}
                                                        data-testid={`model-copy-${model.id}`}
                                                    >
                                                        {model.name || model.id}
                                                    </button>
                                                    <span className="aip-mono">{model.id}</span>
                                                </div>
                                            </td>
                                            <td>
                                                <div className="aip-cap-list">
                                                    {vision && <span className="ar-badge ar-badge-accent" data-testid="badge-vision">{tr('models.vision')}</span>}
                                                    {reasoning && <span className="ar-badge ar-badge-accent" data-testid="badge-reasoning">{tr('models.reasoning')}</span>}
                                                    {!vision && !reasoning && <span className="ar-badge">{tr('models.base')}</span>}
                                                </div>
                                            </td>
                                            <td className="aip-mono">{ctx ? fmt(ctx) : tr('models.notReported')}</td>
                                            <td>
                                                {supportedEfforts.length > 0 ? (
                                                    <div className="aip-effort">
                                                        {supportedEfforts.map(effort => (
                                                            <button
                                                                key={effort}
                                                                type="button"
                                                                className={activeEffort === effort ? 'is-active' : ''}
                                                                data-testid={`effort-${effort}`}
                                                                data-active={activeEffort === effort ? 'true' : 'false'}
                                                                data-default={defaultEffort === effort ? 'true' : 'false'}
                                                                onClick={() => {
                                                                    if (effort === defaultEffort && !reasoningEfforts[model.id]) return;
                                                                    if (effort === reasoningEfforts[model.id]) {
                                                                        setReasoningEffort(model.id, '');
                                                                    } else {
                                                                        setReasoningEffort(model.id, effort);
                                                                    }
                                                                }}
                                                            >
                                                                {effort}
                                                            </button>
                                                        ))}
                                                    </div>
                                                ) : (
                                                    <span className="ar-badge">{tr('common.none')}</span>
                                                )}
                                            </td>
                                            <td>
                                                <button
                                                    type="button"
                                                    className="aip-toggle"
                                                    role="switch"
                                                    aria-checked={model.enabled}
                                                    aria-label={model.enabled ? tr('models.disableModel') : tr('models.enableModel')}
                                                    aria-disabled={saving}
                                                    onClick={() => toggleModel(model.id, !model.enabled)}
                                                    data-testid="provider-model-toggle"
                                                >
                                                    <span className={`aip-toggle-track ${model.enabled ? 'is-on' : ''}`}>
                                                        <span className="aip-toggle-knob" />
                                                    </span>
                                                </button>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )
            ) : (
                <div className="aip-query-grid" data-testid="provider-model-query-view">
                    <form className="aip-query-card" onSubmit={e => { e.preventDefault(); handleRunQuery(); }}>
                        <div className="aip-field">
                            <label htmlFor="query-model">{tr('common.model')}</label>
                            <select
                                id="query-model"
                                className="aip-select"
                                value={selectedQueryModel}
                                onChange={e => setQueryModel(e.target.value)}
                                data-testid="provider-model-query-select"
                            >
                                <option value="">{tr('models.providerDefault')}</option>
                                {queryModels.map(m => (
                                    <option key={m.id} value={m.id}>{m.name || m.id}</option>
                                ))}
                            </select>
                        </div>
                        <div className="aip-field">
                            <label htmlFor="query-prompt">{tr('models.prompt')}</label>
                            <textarea
                                id="query-prompt"
                                className="aip-textarea"
                                placeholder={tr('models.askTheSelectedProviderAShort')}
                                value={queryPrompt}
                                onChange={e => setQueryPrompt(e.target.value)}
                                data-testid="provider-model-query-prompt"
                            />
                        </div>
                        <button
                            type="submit"
                            className="ar-btn ar-btn-primary ar-btn-sm"
                            disabled={!queryPrompt.trim() || queryRunning}
                            data-testid="provider-model-query-run"
                        >
                            {queryRunning ? <><Spinner size="sm" />{' '}{tr('models.running')}</> : tr('models.runProviderQuery')}
                        </button>
                    </form>
                    <div>
                        <div className="aip-panel-head" style={{ border: '1px solid var(--ar-border)', borderBottom: 0, borderRadius: 'var(--ar-radius-sm) var(--ar-radius-sm) 0 0' }}>
                            <div>
                                <h4 className="aip-panel-title" style={{ fontSize: 14 }}>{tr('models.result')}</h4>
                                <p className="aip-panel-desc" data-testid="query-meta">
                                    {queryState.durationMs !== undefined
                                        ? tr('models.modelDurationMsMsValue', { model: queryState.model || selectedQueryModel || tr('models.providerDefault2'), durationMs: queryState.durationMs, value: queryState.sessionId ? ` · ${queryState.sessionId}` : '' })
                                        : tr('models.noQueryHasRunYet')}
                                </p>
                            </div>
                        </div>
                        {queryState.error ? (
                            <pre className="aip-result" style={{ borderTopLeftRadius: 0, borderTopRightRadius: 0, color: 'var(--ar-danger)' }} data-testid="provider-model-query-error">{queryState.error}</pre>
                        ) : queryState.response ? (
                            <pre className="aip-result" style={{ borderTopLeftRadius: 0, borderTopRightRadius: 0 }} data-testid="provider-model-query-result">{queryState.response}</pre>
                        ) : (
                            <pre className="aip-result" style={{ borderTopLeftRadius: 0, borderTopRightRadius: 0, color: 'var(--ar-text-mute)' }} data-testid="provider-model-query-empty">{tr('models.selectAModelEnterAPrompt')}</pre>
                        )}
                    </div>
                </div>
            )}

            {/* Enabled count footer */}
            <div style={{ padding: '8px 16px', borderTop: '1px solid var(--ar-border)', fontSize: 12, color: 'var(--ar-text-mute)' }} data-testid="provider-models-enabled-count">
                {saving ? tr('models.enabledCountOfCountEnabled', { enabledCount, count: models.length }) : tr('models.enabledCountOfCountEnabled2', { enabledCount, count: models.length })}
            </div>
        </section>
    );
}
