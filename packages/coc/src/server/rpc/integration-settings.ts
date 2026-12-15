/**
 * SettingService integration credentials (providers.json: the Azure DevOps
 * organization, the Tavily key) and the browser tool's "Always allow" sites.
 */

import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import type { SettingService } from '@plusplusoneplusplus/coc-api';
import { validateBrowserApprovalUrl } from '@plusplusoneplusplus/coc-shared/coc';
import { addBrowserApprovedSite, readBrowserApprovedSites, removeBrowserApprovedSite } from '../llm-tools/browser-navigation-approval';
import { readProvidersConfig, writeProvidersConfig, type ProvidersFileConfig } from '../providers/providers-config';

type Rpcs = Pick<ServiceImpl<typeof SettingService>,
    'getIntegrationCredentials' | 'updateIntegrationCredentials'
    | 'listBrowserApprovedSites' | 'createBrowserApprovedSite' | 'deleteBrowserApprovedSite'>;

const credentials = (config: ProvidersFileConfig) => ({
    adoOrgUrl: config.providers.ado?.orgUrl ?? '',
    hasTavilyApiKey: !!config.providers.tavily?.apiKey,
});

const MASK: Record<string, string> = {
    ado_org_url: 'ado_org_url', adoOrgUrl: 'ado_org_url',
    tavily_api_key: 'tavily_api_key', tavilyApiKey: 'tavily_api_key',
};

export function createIntegrationSettingRpcs(dataDir: string): Rpcs {
    return {
        async getIntegrationCredentials() {
            return { credentials: credentials(await readProvidersConfig(dataDir)) };
        },

        async updateIntegrationCredentials(req) {
            const paths = (req.updateMask?.paths ?? []).map(p => MASK[p] ?? p);
            const unknown = paths.filter(p => !Object.values(MASK).includes(p));
            if (paths.length === 0 || unknown.length > 0) {
                throw new ConnectError('update_mask must name ado_org_url or tavily_api_key', Code.InvalidArgument);
            }
            const config = await readProvidersConfig(dataDir);
            const providers = { ...config.providers };
            if (paths.includes('ado_org_url')) {
                if (!req.adoOrgUrl.trim()) {throw new ConnectError('ado_org_url must be non-empty', Code.InvalidArgument);}
                providers.ado = { orgUrl: req.adoOrgUrl.trim() };
            }
            if (paths.includes('tavily_api_key')) {
                if (!req.tavilyApiKey.trim()) {throw new ConnectError('tavily_api_key must be non-empty', Code.InvalidArgument);}
                providers.tavily = { apiKey: req.tavilyApiKey.trim() };
            }
            const next: ProvidersFileConfig = { ...config, providers };
            await writeProvidersConfig(next, dataDir);
            return { credentials: credentials(next) };
        },

        listBrowserApprovedSites() {
            return { sites: readBrowserApprovedSites(dataDir) };
        },

        createBrowserApprovedSite(req) {
            const result = validateBrowserApprovalUrl(req.url);
            if (result.site === undefined) {throw new ConnectError(result.error, Code.InvalidArgument);}
            const added = !readBrowserApprovedSites(dataDir).includes(result.site);
            addBrowserApprovedSite(dataDir, result.site);
            return { site: result.site, added, sites: readBrowserApprovedSites(dataDir) };
        },

        deleteBrowserApprovedSite(req) {
            if (!req.site.trim()) {throw new ConnectError('site is required', Code.InvalidArgument);}
            if (!removeBrowserApprovedSite(dataDir, req.site)) {throw new ConnectError(`site '${req.site}' is not listed`, Code.NotFound);}
            return { sites: readBrowserApprovedSites(dataDir) };
        },
    };
}
