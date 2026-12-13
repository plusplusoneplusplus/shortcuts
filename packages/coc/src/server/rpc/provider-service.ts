import { create } from '@bufbuild/protobuf';
import type { ConnectRouter, ServiceImpl } from '@connectrpc/connect';
import { ProviderSchema, ProviderService } from '@plusplusoneplusplus/coc-api';
import { getSupportedReasoningEfforts } from '@plusplusoneplusplus/coc-shared/models/model-reasoning';
import { buildAgentProvidersResponse, listProviderModels, type AgentProvidersRouteContext } from '../agent-providers/agent-providers-routes';

export interface ProviderServiceDeps {
    agentProviders: AgentProvidersRouteContext;
    /** The provider a new chat uses when none is picked. */
    getDefaultProvider: () => string;
}

const EFFORT_NAMES: Record<string, string> = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };

/** ProviderService over the agent-provider status and model catalog the admin page uses. Turned-off providers are left out. */
export function registerProviderService(router: ConnectRouter, deps: ProviderServiceDeps): void {
    const impl: ServiceImpl<typeof ProviderService> = {
        async listProviders() {
            const { providers } = await buildAgentProvidersResponse(deps.agentProviders);
            const enabled = providers.filter(p => p.enabled);
            const result = await Promise.all(enabled.map(async p => {
                const models = p.available ? await listProviderModels(deps.agentProviders, p.id) : [];
                return create(ProviderSchema, {
                    id: p.id,
                    name: p.label,
                    available: p.available,
                    unavailableReason: p.available ? '' : p.reason ?? '',
                    models: models.map(m => ({
                        id: m.id,
                        name: m.name || m.id,
                        efforts: (getSupportedReasoningEfforts(m as Parameters<typeof getSupportedReasoningEfforts>[0]) ?? [])
                            .map(e => ({ id: e, name: EFFORT_NAMES[e] ?? e })),
                    })),
                });
            }));
            return { providers: result, defaultProvider: deps.getDefaultProvider() };
        },
    };
    router.service(ProviderService, impl);
}
