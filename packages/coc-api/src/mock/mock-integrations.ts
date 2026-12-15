import type { JsonValue } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { SettingScopeKind, type SettingScope } from '../gen/coc/v1/setting_pb';

/** SettingService typed keys kept outside the settings store (see setting.proto). */
export interface MockSettingKeys {
    has(scope: SettingScope | undefined, key: string): boolean;
    /** undefined leaves the key out. */
    read(scope: SettingScope, key: string): JsonValue | undefined;
    /** undefined clears the key. */
    write(scope: SettingScope, key: string, value: JsonValue | undefined): void;
}

const INSTRUCTION_KEYS = ['instructions.base', 'instructions.ask', 'instructions.autopilot'];
const DEFAULT_SITES = ['github.com'];
const invalid = (message: string) => new ConnectError(message, Code.InvalidArgument);

/** The browser tool's site for a URL or host: http(s) only, lower-case host (the server also folds subdomains into the registrable domain). */
function siteOf(entry: string): string | undefined {
    const text = entry.trim();
    try {
        const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
        if (!/^https?:$/.test(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {return undefined;}
        return parsed.hostname.replace(/\.$/, '').toLowerCase();
    } catch {
        return undefined;
    }
}

const nonEmpty = (key: string, value: JsonValue | undefined) => {
    if (typeof value !== 'string' || !value.trim()) {throw invalid(`${key} must be a non-empty string`);}
    return value.trim();
};

/**
 * Repo instructions, integration credentials and the browser's approved sites
 * in memory, answering like the server's typed setting keys.
 */
export function createMockIntegrations(repoIds: () => string[] = () => []): MockSettingKeys {
    const instructions = new Map<string, Record<string, string>>();
    let adoOrgUrl = '';
    let tavilyApiKey = '';
    let sites: string[] = [...DEFAULT_SITES];

    const repo = (scope: SettingScope) => {
        if (!repoIds().includes(scope.id)) {throw new ConnectError(`Unknown repo: ${scope.id}`, Code.NotFound);}
        return instructions.get(scope.id) ?? {};
    };
    const server = new Set(['integrations.adoOrgUrl', 'integrations.tavilyApiKey', 'integrations.hasTavilyApiKey', 'browser.approvedSites']);

    return {
        has: (scope, key) => (scope?.kind === SettingScopeKind.SERVER && server.has(key))
            || (scope?.kind === SettingScopeKind.WORKSPACE && INSTRUCTION_KEYS.includes(key)),
        read(scope, key) {
            switch (key) {
                case 'integrations.adoOrgUrl': return adoOrgUrl;
                case 'integrations.hasTavilyApiKey': return !!tavilyApiKey;
                case 'browser.approvedSites': return [...sites];
                case 'integrations.tavilyApiKey': return undefined;
                default: return repo(scope)[key];
            }
        },
        write(scope, key, value) {
            switch (key) {
                case 'integrations.adoOrgUrl': adoOrgUrl = value === undefined ? '' : nonEmpty(key, value); return;
                case 'integrations.tavilyApiKey': tavilyApiKey = value === undefined ? '' : nonEmpty(key, value); return;
                case 'integrations.hasTavilyApiKey': throw invalid(`read-only settings: ${key}`);
                case 'browser.approvedSites': {
                    if (value === undefined) {sites = [...DEFAULT_SITES]; return;}
                    if (!Array.isArray(value)) {throw invalid('browser.approvedSites must be a list of strings');}
                    const next = value.map(v => {
                        const site = typeof v === 'string' ? siteOf(v) : undefined;
                        if (!site) {throw invalid(`${String(v)}: Enter a valid http:// or https:// URL without credentials or wildcards.`);}
                        return site;
                    });
                    sites = [...new Set(next)].sort();
                    return;
                }
                default: {
                    const current = { ...repo(scope) };
                    if (value === undefined) {delete current[key];} else if (typeof value === 'string') {current[key] = value;} else {throw invalid(`${key} must be a string`);}
                    instructions.set(scope.id, current);
                }
            }
        },
    };
}
