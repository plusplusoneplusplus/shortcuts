import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import type { RepoInstructions, SettingService } from '../gen/coc/v1/setting_pb';

export type MockIntegrationRpcs = Pick<ServiceImpl<typeof SettingService>,
    'getRepoInstructions' | 'updateRepoInstructions'
    | 'getIntegrationCredentials' | 'updateIntegrationCredentials'
    | 'listBrowserApprovedSites' | 'createBrowserApprovedSite' | 'deleteBrowserApprovedSite'>;

const MODES = ['base', 'ask', 'autopilot'] as const;
const CREDENTIAL_PATHS: Record<string, 'ado_org_url' | 'tavily_api_key'> = {
    ado_org_url: 'ado_org_url', adoOrgUrl: 'ado_org_url', tavily_api_key: 'tavily_api_key', tavilyApiKey: 'tavily_api_key',
};

/** The browser tool's site for a URL: http(s) only, lower-case host (the server also folds subdomains into the registrable domain). */
function siteOf(url: string): string | undefined {
    try {
        const parsed = new URL(url.trim());
        if (!/^https?:$/.test(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {return undefined;}
        return parsed.hostname.replace(/\.$/, '').toLowerCase();
    } catch {
        return undefined;
    }
}

/**
 * Repo instructions, integration credentials and the browser's approved sites
 * in memory, answering like the server.
 */
export function createMockIntegrations(repoIds: () => string[] = () => []): MockIntegrationRpcs {
    const instructions = new Map<string, Partial<Record<typeof MODES[number], string>>>();
    let adoOrgUrl = '';
    let tavilyApiKey = '';
    let sites: string[] = [];

    const known = (repoId: string) => {
        if (!repoId) {throw new ConnectError('repo_id is required', Code.InvalidArgument);}
        if (!repoIds().includes(repoId)) {throw new ConnectError(`Unknown repo: ${repoId}`, Code.NotFound);}
        return instructions.get(repoId) ?? {};
    };
    const credentials = () => ({ credentials: { adoOrgUrl, hasTavilyApiKey: !!tavilyApiKey } });

    return {
        getRepoInstructions: (req) => ({ instructions: { ...known(req.repoId) } }),
        updateRepoInstructions: (req) => {
            const current = { ...known(req.repoId) };
            const mask = req.updateMask?.paths ?? [];
            if (mask.length === 0 || mask.some(p => !(MODES as readonly string[]).includes(p))) {
                throw new ConnectError('update_mask must name base, ask or autopilot', Code.InvalidArgument);
            }
            for (const mode of mask as (typeof MODES[number])[]) {
                const content = (req.instructions as RepoInstructions | undefined)?.[mode];
                if (content === undefined) {delete current[mode];} else {current[mode] = content;}
            }
            instructions.set(req.repoId, current);
            return { instructions: { ...current } };
        },

        getIntegrationCredentials: () => credentials(),
        updateIntegrationCredentials: (req) => {
            const paths = (req.updateMask?.paths ?? []).map(p => CREDENTIAL_PATHS[p]);
            if (paths.length === 0 || paths.some(p => !p)) {
                throw new ConnectError('update_mask must name ado_org_url or tavily_api_key', Code.InvalidArgument);
            }
            if (paths.includes('ado_org_url')) {
                if (!req.adoOrgUrl.trim()) {throw new ConnectError('ado_org_url must be non-empty', Code.InvalidArgument);}
                adoOrgUrl = req.adoOrgUrl.trim();
            }
            if (paths.includes('tavily_api_key')) {
                if (!req.tavilyApiKey.trim()) {throw new ConnectError('tavily_api_key must be non-empty', Code.InvalidArgument);}
                tavilyApiKey = req.tavilyApiKey.trim();
            }
            return credentials();
        },

        listBrowserApprovedSites: () => ({ sites: [...sites] }),
        createBrowserApprovedSite: (req) => {
            const site = siteOf(req.url);
            if (!site) {throw new ConnectError('Enter a valid http:// or https:// URL without credentials or wildcards.', Code.InvalidArgument);}
            const added = !sites.includes(site);
            if (added) {sites = [...sites, site];}
            return { site, added, sites: [...sites] };
        },
        deleteBrowserApprovedSite: (req) => {
            const site = req.site.trim().toLowerCase();
            if (!site) {throw new ConnectError('site is required', Code.InvalidArgument);}
            if (!sites.includes(site)) {throw new ConnectError(`site '${req.site}' is not listed`, Code.NotFound);}
            sites = sites.filter(s => s !== site);
            return { sites: [...sites] };
        },
    };
}
