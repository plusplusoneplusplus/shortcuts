/** ModelsPage — which models each provider offers in chats, and the models behind the effort levels. */
import { useState } from 'react';
import type { AdminConcreteAgentProvider } from '@plusplusoneplusplus/coc-shared/coc';
import { PROVIDER_LABELS } from '../shared/providerVisuals';
import { ProviderModelsSection } from '../features/models/ProviderModelsSection';
import { ProviderEffortTiersSection } from '../features/models/ProviderEffortTiersSection';
import { PROVIDER_IDS } from './autoRoutingConfig';
import { readModelsProvider } from './openConfiguration';
import type { AdminProviderSettings } from './useAdminProviderSettings';
import { tr } from '../../i18n';

export function ModelsPage({ providers }: { providers: Pick<AdminProviderSettings, 'settings' | 'availability'> }) {
    const { settings, availability } = providers;
    const [provider, setProvider] = useState<AdminConcreteAgentProvider>(
        () => PROVIDER_IDS.find(id => id === readModelsProvider()) ?? settings.defaultProvider);
    const enabled = provider === 'copilot' || settings.enabled[provider];

    return (
        <div className="aip-page" data-testid="models-page">
            <ProviderModelsSection
                provider={provider}
                available={provider === 'copilot' || (enabled && (availability[provider]?.available ?? false))}
                unavailableMessage={enabled ? availability[provider]?.error : tr('admin.turnOnProviderLabelsInAi', { provider: PROVIDER_LABELS[provider] })}
                allProviders={[...PROVIDER_IDS]}
                onProviderChange={setProvider}
            />
            <ProviderEffortTiersSection provider={provider} />
        </div>
    );
}
