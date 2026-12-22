/** ProviderActivitySection — the "Dreams provider activity" queue + history card. */
import { formatProviderActivityTimeout, type AgentProviderWorkActivity } from '../../shared/providerActivity';
import { PROVIDER_LABELS, ProviderAvatar } from '../../shared/providerVisuals';
import { tr } from '../../../i18n';

export interface ProviderActivitySectionProps {
    activity: AgentProviderWorkActivity[];
    error?: string | null;
    onRefresh?: () => void;
}

export function ProviderActivitySection({ activity, error, onRefresh }: ProviderActivitySectionProps) {
    return (
        <section className="aip-auto-card" aria-labelledby="provider-dream-activity-title" data-testid="provider-dream-activity">
            <div className="aip-auto-head">
                <div>
                    <div className="aip-provider-line">
                        <span className="aip-provider-main" id="provider-dream-activity-title">{tr('dreams.dreamsProviderActivity')}</span>
                        <span className="aip-provider-source">{tr('dreams.queueHistory')}</span>
                    </div>
                    <div className="aip-provider-meta">
                        {tr('dreams.activeAndRecentDreamJobsAre')}
                    </div>
                </div>
                {onRefresh && (
                    <button
                        type="button"
                        className="ar-btn ar-btn-secondary ar-btn-sm"
                        onClick={onRefresh}
                        data-testid="provider-dream-activity-refresh"
                    >
                        {tr('common.refresh')}
                    </button>
                )}
            </div>
            {error ? (
                <div className="aip-error-banner" data-testid="provider-dream-activity-error">⚠ {error}</div>
            ) : activity.length === 0 ? (
                <div className="aip-auto-disabled" data-testid="provider-dream-activity-empty">
                    {tr('dreams.noActiveOrRecentDreamsWork')}
                </div>
            ) : (
                <div className="aip-auto-rules">
                    {activity.map(item => {
                        const providerLabel = PROVIDER_LABELS[item.provider] ?? item.provider;
                        const trigger = item.trigger === 'idle' ? tr('dreams.idle') : item.trigger === 'manual' ? tr('dreams.manual') : 'Dreams';
                        const status = item.status ? item.status.replace(/-/g, ' ') : tr('dreams.unknownLower');
                        return (
                            <div className="aip-auto-rule" key={item.id} data-testid={`provider-dream-activity-${item.id}`}>
                                <div className="aip-auto-rule-main">
                                    <ProviderAvatar provider={item.provider} />
                                    <div>
                                        <div className="aip-provider-line">
                                            <span className="aip-provider-main">{item.label}</span>
                                            <span className="ar-badge ar-badge-accent">{providerLabel}</span>
                                        </div>
                                        <div className="aip-provider-meta">
                                            {trigger} · {status} · {item.model ?? tr('dreams.providerDefault2')} · {formatProviderActivityTimeout(item.timeoutMs)}
                                        </div>
                                        {item.error && <div className="aip-install-error">✕ {item.error}</div>}
                                    </div>
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}
        </section>
    );
}
