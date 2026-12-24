/**
 * SettingService typed keys kept outside the config and preference files:
 * integration credentials (providers.json), the browser tool's "Always allow"
 * sites, account rules and bindings (AccountsService) and a repo's custom
 * instruction files. Each is read only when named and written through
 * UpdateSettings like any other key; a removed key clears it.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { JsonValue } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { SettingScopeKind, type SettingScope } from '@plusplusoneplusplus/coc-api';
import { INSTRUCTION_DIR, validateBrowserApprovalUrl } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { getAccountsService, type AccountsService } from '../accounts/accounts-service';
import { readBrowserApprovedSites, writeBrowserApprovedSites } from '../llm-tools/browser-navigation-approval';
import { readProvidersConfig, writeProvidersConfig, type ProvidersFileConfig } from '../providers/providers-config';
import type { PromptSuggestionOps } from '../processes/prompt-suggestion-ops';

export interface SettingKeyDeps {
    dataDir: string;
    accounts?: AccountsService;
    /** Resolves workspace ids to checkouts for the instructions.* keys. */
    store?: Pick<ProcessStore, 'getWorkspaces'>;
    promptSuggestions?: PromptSuggestionOps;
}

/** One typed key: `read` answers undefined to leave it out; `write(undefined)` clears it. */
interface TypedKey {
    scopes: SettingScopeKind[];
    read?(scope: SettingScope, key: string): Promise<unknown>;
    write?(scope: SettingScope, key: string, value: JsonValue | undefined): Promise<void>;
}

const INSTRUCTION_FILES: Record<string, string> = {
    'instructions.base': 'instructions.md',
    'instructions.ask': 'instructions-ask.md',
    'instructions.autopilot': 'instructions-autopilot.md',
};
const BINDINGS_PREFIX = 'accounts.bindings.';

const invalid = (message: string) => new ConnectError(message, Code.InvalidArgument);

function nonEmptyString(key: string, value: JsonValue | undefined): string {
    if (typeof value !== 'string' || !value.trim()) {throw invalid(`${key} must be a non-empty string`);}
    return value.trim();
}

/** A stored entry is a bare host name; a new one may be a URL. */
function approvedSite(entry: JsonValue): string {
    if (typeof entry !== 'string') {throw invalid('browser.approvedSites must be a list of strings');}
    const result = validateBrowserApprovalUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(entry) ? entry : `https://${entry}`);
    if (result.site === undefined) {throw invalid(`${entry}: ${result.error}`);}
    return result.site;
}

export function createSettingKeys(deps: SettingKeyDeps) {
    const accounts = () => deps.accounts ?? getAccountsService(deps.dataDir);
    const updateProviders = async (edit: (providers: ProvidersFileConfig['providers']) => void) => {
        const config = await readProvidersConfig(deps.dataDir);
        const providers = { ...config.providers };
        edit(providers);
        await writeProvidersConfig({ ...config, providers }, deps.dataDir);
    };
    const repoRoot = async (scope: SettingScope): Promise<string> => {
        if (!deps.store) {throw new ConnectError('repo instructions are not available on this server', Code.Unimplemented);}
        const ws = (await deps.store.getWorkspaces()).find(w => w.id === scope.id);
        if (!ws) {throw new ConnectError(`Unknown repo: ${scope.id}`, Code.NotFound);}
        return ws.rootPath;
    };
    const bindingScope = (scope: SettingScope) => (scope.kind === SettingScopeKind.PROJECT ? 'project' : 'repo');

    const SERVER = [SettingScopeKind.SERVER];
    const keys: Record<string, TypedKey> = {
        'promptAutocomplete.status': {
            scopes: SERVER,
            read: async () => await deps.promptSuggestions?.status?.() ?? {},
        },
        'integrations.adoOrgUrl': {
            scopes: SERVER,
            read: async () => (await readProvidersConfig(deps.dataDir)).providers.ado?.orgUrl ?? '',
            write: (_s, key, value) => updateProviders(p => {
                if (value === undefined) {delete p.ado;} else {p.ado = { orgUrl: nonEmptyString(key, value) };}
            }),
        },
        'integrations.tavilyApiKey': {
            scopes: SERVER,
            write: (_s, key, value) => updateProviders(p => {
                if (value === undefined) {delete p.tavily;} else {p.tavily = { apiKey: nonEmptyString(key, value) };}
            }),
        },
        'integrations.hasTavilyApiKey': {
            scopes: SERVER,
            read: async () => !!(await readProvidersConfig(deps.dataDir)).providers.tavily?.apiKey,
        },
        'browser.approvedSites': {
            scopes: SERVER,
            read: async () => readBrowserApprovedSites(deps.dataDir),
            write: async (_s, _key, value) => {
                if (value !== undefined && !Array.isArray(value)) {throw invalid('browser.approvedSites must be a list of strings');}
                writeBrowserApprovedSites(deps.dataDir, value?.map(approvedSite));
            },
        },
        'accounts.rules': {
            scopes: SERVER,
            read: async () => (await accounts().list()).rules,
            write: async (_s, _key, value) => {
                const rules = value ?? [];
                if (!Array.isArray(rules) || rules.some(r => !r || typeof r !== 'object' || Array.isArray(r)
                    || typeof (r as Record<string, JsonValue>).pattern !== 'string' || typeof (r as Record<string, JsonValue>).login !== 'string')) {
                    throw invalid('accounts.rules must be a list of {pattern, login}');
                }
                const { invalid: bad } = await accounts().setRules(rules.map(r => ({ pattern: String((r as Record<string, JsonValue>).pattern), login: String((r as Record<string, JsonValue>).login) })));
                if (bad.length) {throw invalid(`Invalid rule patterns: ${bad.join(', ')}`);}
            },
        },
        ...Object.fromEntries(Object.entries(INSTRUCTION_FILES).map(([key, file]): [string, TypedKey] => [key, {
            scopes: [SettingScopeKind.WORKSPACE],
            read: async scope => {
                const root = await repoRoot(scope);
                try {
                    return await fs.promises.readFile(path.join(root, INSTRUCTION_DIR, file), 'utf-8');
                } catch {
                    return undefined;
                }
            },
            write: async (scope, k, value) => {
                const dir = path.join(await repoRoot(scope), INSTRUCTION_DIR);
                if (value === undefined) {
                    await fs.promises.rm(path.join(dir, file), { force: true });
                    return;
                }
                if (typeof value !== 'string') {throw invalid(`${k} must be a string`);}
                await fs.promises.mkdir(dir, { recursive: true });
                await fs.promises.writeFile(path.join(dir, file), value, 'utf-8');
            },
        }])),
    };
    const binding: TypedKey = {
        scopes: [SettingScopeKind.WORKSPACE, SettingScopeKind.PROJECT],
        read: async (scope, key) => {
            const host = key.slice(BINDINGS_PREFIX.length);
            return (await accounts().list()).bindings.find(b => b.scope === bindingScope(scope) && b.key === scope.id && b.host === host)?.login;
        },
        write: async (scope, key, value) => {
            const host = key.slice(BINDINGS_PREFIX.length).trim().toLowerCase();
            if (!host) {throw invalid(`${key}: host is required`);}
            if (value !== undefined && typeof value !== 'string') {throw invalid(`${key} must be a string`);}
            await accounts().setBinding(bindingScope(scope), scope.id, host, value?.trim() || null);
        },
    };

    const checkScope = (scope: SettingScope) => {
        if (scope.kind !== SettingScopeKind.SERVER && !scope.id) {throw invalid('scope.id is required');}
    };
    const find = (scope: SettingScope | undefined, key: string): TypedKey | undefined => {
        const entry = key.startsWith(BINDINGS_PREFIX) ? binding : keys[key];
        return entry && scope && entry.scopes.includes(scope.kind) ? entry : undefined;
    };

    return {
        /** Whether `key` is a typed key at this scope. */
        has: (scope: SettingScope | undefined, key: string) => find(scope, key) !== undefined,

        /** The named typed keys' values, leaving out unset and write-only ones. */
        async read(scope: SettingScope, names: string[]): Promise<[string, unknown][]> {
            checkScope(scope);
            const entries = await Promise.all(names.map(async k => [k, await find(scope, k)?.read?.(scope, k)] as [string, unknown]));
            return entries.filter(([, v]) => v !== undefined);
        },

        /** Writes (or, for `undefined`, clears) typed keys in order; read-only keys are InvalidArgument. */
        async write(scope: SettingScope, entries: [string, JsonValue | undefined][]): Promise<void> {
            checkScope(scope);
            const readOnly = entries.filter(([k]) => !find(scope, k)?.write).map(([k]) => k);
            if (readOnly.length) {throw invalid(`read-only settings: ${readOnly.join(', ')}`);}
            for (const [k, v] of entries) {await find(scope, k)!.write!(scope, k, v);}
        },
    };
}
