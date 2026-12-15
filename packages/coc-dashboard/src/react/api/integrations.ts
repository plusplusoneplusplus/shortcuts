/**
 * Repo instructions, integration credentials (Azure DevOps organization,
 * Tavily key) and the browser tool's "Always allow" sites over
 * SettingService, aimed at the server (and through the fetch) of the
 * clone-aware `CocClient` the caller holds. Errors are Connect errors;
 * `getSpaCocClientErrorMessage` reads their message.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { SettingService } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

export type InstructionMode = 'base' | 'ask' | 'autopilot';
export type RepoInstructionsView = Record<InstructionMode, string | null>;

export interface IntegrationCredentialsView {
    adoOrgUrl: string;
    hasTavilyApiKey: boolean;
}

export interface BrowserSiteAdded {
    site: string;
    added: boolean;
    sites: string[];
}

type Target = Pick<CocClient, 'options'>;

function settings(client: Target) {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return createRpcClient(SettingService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch });
}

export function repoInstructionsApi(client: Target) {
    const view = (i?: Partial<Record<InstructionMode, string>>): RepoInstructionsView => ({
        base: i?.base ?? null, ask: i?.ask ?? null, autopilot: i?.autopilot ?? null,
    });
    return {
        async get(repoId: string): Promise<RepoInstructionsView> {
            return view((await settings(client).getRepoInstructions({ repoId })).instructions);
        },
        async save(repoId: string, mode: InstructionMode, content: string): Promise<RepoInstructionsView> {
            const res = await settings(client).updateRepoInstructions({ repoId, instructions: { [mode]: content }, updateMask: { paths: [mode] } });
            return view(res.instructions);
        },
        async remove(repoId: string, mode: InstructionMode): Promise<RepoInstructionsView> {
            const res = await settings(client).updateRepoInstructions({ repoId, instructions: {}, updateMask: { paths: [mode] } });
            return view(res.instructions);
        },
    };
}

export function integrationCredentialsApi(client: Target) {
    const view = (c?: { adoOrgUrl: string; hasTavilyApiKey: boolean }): IntegrationCredentialsView => ({
        adoOrgUrl: c?.adoOrgUrl ?? '', hasTavilyApiKey: c?.hasTavilyApiKey ?? false,
    });
    return {
        async get(): Promise<IntegrationCredentialsView> {
            return view((await settings(client).getIntegrationCredentials({})).credentials);
        },
        async saveAdoOrgUrl(adoOrgUrl: string): Promise<IntegrationCredentialsView> {
            return view((await settings(client).updateIntegrationCredentials({ updateMask: { paths: ['ado_org_url'] }, adoOrgUrl })).credentials);
        },
        async saveTavilyApiKey(tavilyApiKey: string): Promise<IntegrationCredentialsView> {
            return view((await settings(client).updateIntegrationCredentials({ updateMask: { paths: ['tavily_api_key'] }, tavilyApiKey })).credentials);
        },
    };
}

export function browserSitesApi(client: Target) {
    return {
        async list(): Promise<string[]> {
            return (await settings(client).listBrowserApprovedSites({})).sites;
        },
        async add(url: string): Promise<BrowserSiteAdded> {
            const { site, added, sites } = await settings(client).createBrowserApprovedSite({ url });
            return { site, added, sites };
        },
        /** The sites left, or null when the site was not listed. */
        async remove(site: string): Promise<string[] | null> {
            try {
                return (await settings(client).deleteBrowserApprovedSite({ site })).sites;
            } catch (error) {
                if (error instanceof ConnectError && error.code === Code.NotFound) {return null;}
                throw error;
            }
        },
    };
}
