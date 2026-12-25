/**
 * The agent providers when `coc-server` reads their models and plan usage
 * (`COC_STORE_OWNER_AGENT_CATALOG=server`): what its ExtensionService handler
 * asks this process for (`rust/server/src/services/agent_providers.rs`), and
 * the usage that this process's quota cache reads from it.
 */
import { ConnectError } from '@connectrpc/connect';
import type { AgentProvidersQuotaResponse } from '@plusplusoneplusplus/coc-shared/coc';
import type { AgentLaunch } from '../../agents/server-agent-catalog';
import { launchOrError, serverAgentQuota, type QuotaAsk } from '../../agents/server-agent-catalog';
import type { FrontRegistration } from '../front-events';
import { getResolvedInstallState, noteProviderInstall, providerInstallPlan, providerToolVersion, type ProviderInstallState } from '../providers/provider-install';
import { buildAgentProvidersResponse, clearProviderModelCache, listProviderModels, queryProviderModel, type AgentProvidersRouteContext } from './agent-providers-routes';

export interface AgentProvidersFrontDeps {
    agentProviders: AgentProvidersRouteContext;
    /** The provider a new chat uses when none is picked. */
    getDefaultProvider: () => string;
    /** Where coc-server runs `npm install` for a provider (the coc package root). */
    cocInstallDir?: string;
    /** Every registered SDK's own availability check, by provider id. */
    checkSdks?: () => Promise<Record<string, { available: boolean; error?: string }>>;
}

type LaunchContext = Pick<AgentProvidersRouteContext, 'runtimeConfigService' | 'getCopilotSdkService' | 'getCodexSdkService' | 'getClaudeSdkService'>;

/** Every provider, whether it is turned on, and how its tool starts. */
async function launches(ctx: LaunchContext): Promise<QuotaAsk[]> {
    const { codex, claude, freehand } = ctx.runtimeConfigService.config;
    const none = { error: 'its tool is not started here' };
    const ask = async (id: string, enabled: boolean, service?: { catalogLaunch(): Promise<AgentLaunch> }): Promise<QuotaAsk> => {
        if (!enabled || !service) {return { id, enabled, launch: none };}
        return { id, enabled, launch: await launchOrError(service) };
    };
    return Promise.all([
        ask('copilot', true, ctx.getCopilotSdkService?.()),
        ask('codex', codex?.enabled ?? false, ctx.getCodexSdkService?.()),
        ask('claude', claude?.enabled ?? false, ctx.getClaudeSdkService?.()),
        ask('freehand', freehand?.enabled ?? false),
    ]);
}

/** The plan usage, read by coc-server. */
export async function readServerQuota(ctx: LaunchContext): Promise<AgentProvidersQuotaResponse> {
    return serverAgentQuota<AgentProvidersQuotaResponse>(await launches(ctx));
}

export function agentProvidersFrontRegistration({ agentProviders: deps }: { agentProviders: AgentProvidersFrontDeps | undefined }): FrontRegistration {
    if (!deps) {return {};}
    const ctx = deps.agentProviders;
    return {
        events: {
            /** coc-server read the plan usage for a page: the queue's quota pause goes by it too. */
            'agent-quota-read': { fields: ['quota'], handle: ({ quota }) => ctx.quotaCache?.accept(JSON.parse(quota) as AgentProvidersQuotaResponse) },
            /** How an install in coc-server goes. */
            'provider-install': {
                fields: ['provider', 'state'],
                handle: ({ provider, state }) => {
                    noteProviderInstall(provider, JSON.parse(state) as ProviderInstallState);
                    clearProviderModelCache(provider);
                },
            },
        },
        queries: {
            'provider-install': async ({ provider }) => typeof provider === 'string' ? providerInstallPlan(provider, deps.cocInstallDir) : undefined,
            /** How coc-server asks Copilot for a small one-off answer (`rust/server/src/transforms.rs`). */
            'copilot-transform': async ({ cli }) => await ctx.getCopilotSdkService?.()?.transformLaunch(cli === true) ?? { transport: 'sdk', launch: { error: 'Copilot is not set up' } },
            /** How `provider`'s tool starts, or the `error` why it can't (`rust/server/src/review_tests.rs`). */
            'agent-launch': async ({ provider }) => {
                const ask = (await launches(ctx)).find(({ id }) => id === provider);
                return ask?.enabled ? ask.launch : { error: `${String(provider)} is not turned on` };
            },
            /** The providers' state and how their tools start; with `checkSdk` also whether each one answers. */
            'agent-providers': async ({ checkSdk }) => {
                const [{ providers }, asks, sdks] = await Promise.all([
                    buildAgentProvidersResponse(ctx), launches(ctx), checkSdk === true ? deps.checkSdks?.() : undefined,
                ]);
                return {
                    configPath: ctx.configPath ?? ctx.getConfigFilePath(),
                    defaultProvider: deps.getDefaultProvider(),
                    providers: providers.map(({ id, label, enabled, available, reason, locked, installStatus }) => ({
                        id, label, enabled, available,
                        reason: available ? '' : reason ?? '',
                        locked: locked === true,
                        installStatus: installStatus ?? '',
                        installError: installStatus === 'install-failed' ? getResolvedInstallState(id).error ?? '' : '',
                        toolVersion: providerToolVersion(id),
                        sdkAvailable: sdks?.[id]?.available ?? false,
                        sdkError: sdks?.[id]?.error ?? '',
                        launch: asks.find(ask => ask.id === id)?.launch,
                    })),
                };
            },
            /** Freehand's models, as JSON text: this process still runs it. */
            'freehand-models': async () => JSON.stringify(await listProviderModels(ctx, 'freehand')),
            /** One prompt to a Freehand model, outside any chat: its answer, or the provider's `error`. */
            'freehand-ask': async ({ prompt, model, timeoutMs }) => {
                try {
                    return await queryProviderModel(ctx, 'freehand', { prompt: String(prompt), model: String(model), timeoutMs: Number(timeoutMs) || undefined });
                } catch (error) {
                    return { error: error instanceof ConnectError ? error.rawMessage : String(error) };
                }
            },
        },
    };
}
