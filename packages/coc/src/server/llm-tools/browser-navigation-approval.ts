import { callNativeToolSync } from './native-tool';
export { browserApprovalSite } from '@plusplusoneplusplus/coc-native';

/** Sites the user chose to always allow, for every workspace; major sites until they edit the list. */
export function readBrowserApprovedSites(dataDir: string): string[] {
    return callNativeToolSync('browserSites.list', { dataDir });
}

/** Replaces the global "Always allow" list; without `sites`, with the default one. */
export function writeBrowserApprovedSites(dataDir: string, sites?: string[]): void {
    callNativeToolSync('browserSites.replace', { dataDir, sites });
}

/** Adds a site to the global "Always allow" list. */
export function addBrowserApprovedSite(dataDir: string, site: string): void {
    callNativeToolSync('browserSites.add', { dataDir, site });
}

/**
 * Approval memory for agent-driven navigation: "Allow once" sites live in memory
 * per conversation (workspaceId + processId); "Always allow" sites persist in the
 * global list under the data dir.
 */
export class BrowserNavigationApprovals {
    private readonly once = new Map<string, Set<string>>();

    constructor(private readonly dataDir: string) {}

    isAllowed(workspaceId: string, processId: string, site: string): boolean {
        return !!this.once.get(conversationKey(workspaceId, processId))?.has(site)
            || readBrowserApprovedSites(this.dataDir).includes(site);
    }

    allowOnce(workspaceId: string, processId: string, site: string): void {
        const key = conversationKey(workspaceId, processId);
        let sites = this.once.get(key);
        if (!sites) {
            sites = new Set();
            this.once.set(key, sites);
        }
        sites.add(site);
    }

    allowAlways(site: string): void {
        addBrowserApprovedSite(this.dataDir, site);
    }

    forgetConversation(workspaceId: string, processId: string): void {
        this.once.delete(conversationKey(workspaceId, processId));
    }
}

function conversationKey(workspaceId: string, processId: string): string {
    return JSON.stringify([workspaceId, processId]);
}
