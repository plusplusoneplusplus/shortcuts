/** ProviderEffortTiersSection — admin editor for per-provider effort tier mappings. */
import { readEffortTierSettingsTarget } from '../../admin/openConfiguration';
import React, { useMemo, useEffect, useRef } from 'react';
import { TIER_KEYS, useProviderEffortTiers, type EffortTierKey } from '../../hooks/useProviderEffortTiers';
import { useProviderModels, type AgentProvider, type ProviderModelInfo } from '../../hooks/useProviderModels';
import { Spinner } from '../../ui';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { useAdminSaveShortcut } from '../../admin/useAdminSaveShortcut';
import { useAdminDirtyGuard, useAdminServer } from '../../admin/adminTarget';
import { tr } from '../../../i18n';

const TIER_LABELS: Record<EffortTierKey, string> = {
    'very-low': tr('models.veryLow'),
    low: tr('models.low'),
    medium: tr('models.medium'),
    high: tr('models.high'),
};

interface ProviderEffortTiersSectionProps {
    provider: AgentProvider;
}

function getReasoningEffortOptions(model: ProviderModelInfo | undefined): string[] {
    if (!model) return [];
    return model.supportedReasoningEfforts ?? [];
}

export function ProviderEffortTiersSection({ provider }: ProviderEffortTiersSectionProps) {
    const sectionRef = useRef<HTMLElement>(null);
    const adminServer = useAdminServer();
    const owner = useMemo(() => adminServer.isRemote ? { baseUrl: adminServer.cacheScope, client: adminServer.client, target: { apiBase: adminServer.apiBase, fetch: adminServer.fetch } } : undefined, [adminServer]);
    const { models, loading: modelsLoading } = useProviderModels(provider, owner);
    const {
        tiers, loading, error, saveError, saving, dirty,
        setTier, clearTier, save, cancel, reload,
    } = useProviderEffortTiers(provider, owner?.baseUrl, owner?.client);
    useEffect(() => {
        if (!loading && !modelsLoading && !error && readEffortTierSettingsTarget()) {
            sectionRef.current?.scrollIntoView?.({ block: 'nearest' });
            sectionRef.current?.focus({ preventScroll: true });
        }
    }, [loading, modelsLoading, error]);
    useAdminDirtyGuard(`effort-tiers:${provider}`, { label: tr('models.providerEffortTiers', { provider }), dirty, saving, save });
    useAdminSaveShortcut(true, [{ dirty, saving: saving || loading || modelsLoading || error !== null, onSave: save }]);

    const modelMap = useMemo(() => {
        const map = new Map<string, ProviderModelInfo>();
        for (const m of models) map.set(m.id, m);
        return map;
    }, [models]);

    // Models sorted: enabled first, then by id
    const sortedModels = useMemo(
        () => [...models].sort((a, b) => (b.enabled ? 1 : 0) - (a.enabled ? 1 : 0)),
        [models],
    );

    const providerLabel = provider === 'copilot' ? 'Copilot' : provider === 'codex' ? 'Codex' : 'Claude';

    if (loading || modelsLoading) {
        return (
            <section className="ar-card" data-testid="provider-effort-tiers-loading">
                <header className="aip-panel-head">
                    <div>
                        <h3 className="aip-panel-title">{tr('models.effortTiers')}</h3>
                        <p className="aip-panel-desc">{tr('models.loadingProviderLabelEffortTiers', { providerLabel })}</p>
                    </div>
                </header>
                <div className="aip-empty"><Spinner size="sm" />{' '}{tr('common.loading')}</div>
            </section>
        );
    }

    if (error) {
        return (
            <section className="ar-card" data-testid="provider-effort-tiers-error">
                <header className="aip-panel-head">
                    <div>
                        <h3 className="aip-panel-title">{tr('models.effortTiers')}</h3>
                        <p className="aip-panel-desc">{tr('models.failedToLoadEffortTiersError', { error })}</p>
                    </div>
                </header>
                <div className="aip-empty">
                    <button
                        type="button"
                        className="ar-btn ar-btn-secondary ar-btn-sm"
                        onClick={reload}
                        data-testid="provider-effort-tiers-retry"
                    >
                        {tr('common.retry')}
                    </button>
                </div>
            </section>
        );
    }

    return (
        <section ref={sectionRef} tabIndex={-1} className="ar-card" data-testid="provider-effort-tiers-section" aria-labelledby="effort-tiers-title">
            <header className="aip-panel-head">
                <div>
                    <h3 className="aip-panel-title" id="effort-tiers-title">{tr('models.effortTiers')}</h3>
                    <p className="aip-panel-desc">
                        {tr('models.mapEachEffortLevelVeryLow')}
                    </p>
                </div>
            </header>

            {saveError && (
                <div className="aip-error-banner" data-testid="effort-tiers-save-error">
                    ⚠ {saveError}
                </div>
            )}

            <div className="aip-tier-table" data-testid="effort-tiers-table">
                <table aria-label={tr('models.effortTiers2')}>
                    <thead>
                        <tr>
                            <th>{tr('models.tier')}</th>
                            <th>{tr('common.model')}</th>
                            <th>{tr('models.reasoningEffort')}</th>
                            <th>{tr('models.actions')}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {TIER_KEYS.map(tier => {
                            const entry = tiers[tier];
                            const selectedModel = entry?.model ?? '';
                            const selectedEffort = entry?.reasoningEffort ?? '';
                            const isDefault = entry?.source === 'default';
                            const modelInfo = selectedModel ? modelMap.get(selectedModel) : undefined;
                            const effortOptions = getReasoningEffortOptions(modelInfo);
                            const supportsReasoning = effortOptions.length > 0;

                            return (
                                <tr key={tier} data-testid={`effort-tier-row-${tier}`}>
                                    <td>
                                        <span className="aip-tier-label" data-testid={`effort-tier-name-${tier}`}>
                                            {TIER_LABELS[tier]}
                                        </span>
                                        {isDefault && (
                                            <span
                                                className="aip-tier-default-badge"
                                                data-testid={`effort-tier-default-badge-${tier}`}
                                                title={tr('models.hardcodedProviderDefaultEditingThisRow')}
                                            >
                                                {tr('common.default')}
                                            </span>
                                        )}
                                    </td>
                                    <td>
                                        <select
                                            className="aip-select"
                                            aria-label={tr('models.tierLabelsTierModel', { TIER_LABELS: TIER_LABELS[tier] })}
                                            value={selectedModel}
                                            onChange={e => {
                                                const model = e.target.value;
                                                if (!model) {
                                                    clearTier(tier);
                                                } else {
                                                    setTier(tier, model, '');
                                                }
                                            }}
                                            data-testid={`effort-tier-model-select-${tier}`}
                                        >
                                            <option value="">{tr('models.notSet')}</option>
                                            {selectedModel && !modelInfo && (
                                                // Keep a configured/default model visible even when the
                                                // provider catalog does not list it, so the row never
                                                // renders a blank selection.
                                                <option value={selectedModel}>{selectedModel}</option>
                                            )}
                                            {sortedModels.map(m => (
                                                <option key={m.id} value={m.id}>
                                                    {m.name || m.id}{!m.enabled ? ` ${tr('models.disabled')}` : ''}
                                                </option>
                                            ))}
                                        </select>
                                    </td>
                                    <td>
                                        <select
                                            className="aip-select"
                                            aria-label={tr('models.tierLabelsTierReasoningEffort', { TIER_LABELS: TIER_LABELS[tier] })}
                                            value={selectedEffort}
                                            disabled={!selectedModel || !supportsReasoning}
                                            onChange={e => {
                                                if (selectedModel) {
                                                    setTier(tier, selectedModel, e.target.value);
                                                }
                                            }}
                                            title={!selectedModel
                                                    ? tr('models.selectAModelFirst')
                                                    : !supportsReasoning
                                                    ? tr('models.thisModelDoesNotSupportReasoning')
                                                    : undefined}
                                            data-testid={`effort-tier-effort-select-${tier}`}
                                        >
                                            <option value="">{tr('models.auto')}</option>
                                            {selectedEffort && !effortOptions.includes(selectedEffort) && (
                                                // Keep a stored effort visible when the catalog does not
                                                // advertise it for this model (legacy config or unknown model).
                                                <option value={selectedEffort}>{selectedEffort}</option>
                                            )}
                                            {effortOptions.map(e => (
                                                <option key={e} value={e}>{e}</option>
                                            ))}
                                        </select>
                                    </td>
                                    <td>
                                        {selectedModel && !isDefault && (
                                            <button
                                                type="button"
                                                className="ar-btn ar-btn-ghost ar-btn-sm"
                                                onClick={() => clearTier(tier)}
                                                aria-label={tr('models.revertTierLabelsTierToDefault', { TIER_LABELS: TIER_LABELS[tier] })}
                                                title={tr('models.revertToProviderDefault')}
                                                data-testid={`effort-tier-clear-${tier}`}
                                            >
                                                {tr('common.clear')}
                                            </button>
                                        )}
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>

            <footer className="ar-card-foot">
                {dirty && (
                    <span className="ar-dirty-note">
                        <span className="ar-dirty-pulse" aria-hidden="true" />
                        {tr('models.unsavedChanges')}
                    </span>
                )}
                <button
                    type="button"
                    className="ar-btn ar-btn-ghost ar-btn-sm"
                    onClick={cancel}
                    disabled={saving || !dirty}
                    data-testid="effort-tiers-cancel"
                >
                    {tr('common.cancel')}
                </button>
                <button
                    type="button"
                    className="ar-btn ar-btn-primary ar-btn-sm"
                    onClick={save}
                    disabled={!dirty || saving}
                    data-testid="effort-tiers-save"
                >
                    {saving && <Spinner size="sm" />}
                    {tr('models.saveChanges')}
                </button>
            </footer>
        </section>
    );
}
