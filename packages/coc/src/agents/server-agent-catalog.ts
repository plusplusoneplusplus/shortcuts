/**
 * The providers' model lists and plan usage as `coc-server` reads them
 * (`COC_STORE_OWNER_AGENT_CATALOG=server`, `rust/server/src/agent_catalog.rs`
 * in coc-native). This process finds a provider's command line tool and says
 * how it starts; coc-server starts it.
 */
import { internalChannel, storeOwner, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';

/** Above what a tool that is slow to start and to answer can take. */
const READ_TIMEOUT_MS = 5 * 60_000;

/** How a provider's tool starts, in coc-server's environment. */
export interface AgentLaunch {
    command: string;
    args: string[];
    /** What the tool needs changed in the environment. Never a token: coc-server reads the sign-ins itself. */
    set: Record<string, string>;
    unset: string[];
    /** Added to an error, to say how the tool was started. */
    note?: string;
    /** Copilot: the app its Microsoft sign-in is for. */
    entraClientId?: string;
    /** Codex: the proxy its arguments send it to; coc-server checks that it answers before a question. */
    proxy?: string;
    /** Claude: the Agent SDK version the tool is told. */
    sdkVersion?: string;
    /** Claude: what its last turn said about the plan. */
    turnQuota?: { quotaSnapshots: object };
}

/** How a provider's tool starts, or why it can't. */
export function launchOrError(service: { catalogLaunch(): Promise<AgentLaunch> }): Promise<AgentLaunch | { error: string }> {
    return service.catalogLaunch().catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
}

/** A launch in `env`, said as what differs from this process's environment, which coc-server has too. */
export function agentLaunch(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): AgentLaunch {
    return {
        command, args,
        set: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== process.env[entry[0]])),
        unset: Object.keys(process.env).filter(name => env[name] === undefined),
    };
}

export type AgentCatalogChannel = Pick<InternalChannelClient, 'call'>;

export function agentCatalogInServer(): boolean {
    return storeOwner('agent_catalog') === 'server';
}

/** The models `provider` lists now. */
export async function serverAgentModels<T>(provider: string, launch: AgentLaunch, channel: AgentCatalogChannel = internalChannel()): Promise<T[]> {
    const answer = await channel.call<{ json?: string; error?: string }>('agent_catalog', 'models', { provider, launch }, READ_TIMEOUT_MS);
    if (answer.json === undefined) {throw new Error(answer.error);}
    return JSON.parse(answer.json) as T[];
}

/** Drop what coc-server knows of `provider`'s models, or of everyone's. */
export async function forgetServerAgentModels(provider?: string, channel: AgentCatalogChannel = internalChannel()): Promise<void> {
    await channel.call('agent_catalog', 'forget', { provider });
}

/** A provider whose plan usage is asked for, with its launch or why there is none. */
export interface QuotaAsk {
    id: string;
    enabled: boolean;
    launch: AgentLaunch | { error: string };
}

/** The plan usage of the enabled `providers`, read now, and when. */
export function serverAgentQuota<T>(providers: QuotaAsk[], channel: AgentCatalogChannel = internalChannel()): Promise<T> {
    return channel.call<T>('agent_catalog', 'quota', { providers }, READ_TIMEOUT_MS);
}
