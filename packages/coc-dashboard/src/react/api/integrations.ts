/**
 * Repo instructions, integration credentials (Azure DevOps organization,
 * Tavily key) and the browser tool's "Always allow" sites: typed
 * SettingService keys ("instructions.<mode>" at WORKSPACE scope,
 * "integrations.*" and "browser.approvedSites" at SERVER scope), aimed at the
 * server (and through the fetch) of the clone-aware `CocClient` the caller
 * holds. Errors are Connect errors; `getSpaCocClientErrorMessage` reads their
 * message.
 */

import { fromJson, toJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema, type Value } from '@bufbuild/protobuf/wkt';
import { SettingScopeKind, SettingService, type SettingScope } from '@plusplusoneplusplus/coc-api';
import { validateBrowserApprovalUrl } from '@plusplusoneplusplus/coc-shared/coc';
import type { CocClient } from './coc-client';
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
    const rpc = createRpcClient(SettingService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch });
    const json = (values: Record<string, Value>): Record<string, JsonValue> =>
        Object.fromEntries(Object.entries(values).map(([k, v]) => [k, toJson(ValueSchema, v)]));
    return {
        async get(scope: SettingScope, keys: string[]) {
            return json((await rpc.getSettings({ scope, keys })).values);
        },
        async set(scope: SettingScope, values: Record<string, JsonValue>, removeKeys: string[] = []) {
            const answer = await rpc.updateSettings({
                scope, removeKeys, values: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, fromJson(ValueSchema, v)])),
            });
            return json(answer.values);
        },
    };
}

const SERVER = { kind: SettingScopeKind.SERVER } as SettingScope;
const MODES: InstructionMode[] = ['base', 'ask', 'autopilot'];
const instructionKey = (mode: InstructionMode) => `instructions.${mode}`;

export function repoInstructionsApi(client: Target) {
    const scope = (repoId: string) => ({ kind: SettingScopeKind.WORKSPACE, id: repoId }) as SettingScope;
    const read = async (repoId: string): Promise<RepoInstructionsView> => {
        const values = await settings(client).get(scope(repoId), MODES.map(instructionKey));
        return Object.fromEntries(MODES.map(m => [m, typeof values[instructionKey(m)] === 'string' ? values[instructionKey(m)] : null])) as RepoInstructionsView;
    };
    return {
        get: read,
        async save(repoId: string, mode: InstructionMode, content: string): Promise<void> {
            await settings(client).set(scope(repoId), { [instructionKey(mode)]: content });
        },
        async remove(repoId: string, mode: InstructionMode): Promise<void> {
            await settings(client).set(scope(repoId), {}, [instructionKey(mode)]);
        },
    };
}

export function integrationCredentialsApi(client: Target) {
    const read = async (): Promise<IntegrationCredentialsView> => {
        const values = await settings(client).get(SERVER, ['integrations.adoOrgUrl', 'integrations.hasTavilyApiKey']);
        return { adoOrgUrl: String(values['integrations.adoOrgUrl'] ?? ''), hasTavilyApiKey: values['integrations.hasTavilyApiKey'] === true };
    };
    return {
        get: read,
        async saveAdoOrgUrl(adoOrgUrl: string): Promise<void> {
            await settings(client).set(SERVER, { 'integrations.adoOrgUrl': adoOrgUrl });
        },
        async saveTavilyApiKey(tavilyApiKey: string): Promise<void> {
            await settings(client).set(SERVER, { 'integrations.tavilyApiKey': tavilyApiKey });
        },
    };
}

const SITES = 'browser.approvedSites';
const siteList = (v: JsonValue | undefined): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);

export function browserSitesApi(client: Target) {
    const list = async () => siteList((await settings(client).get(SERVER, [SITES]))[SITES]);
    const write = async (sites: string[]) => siteList((await settings(client).set(SERVER, { [SITES]: sites }))[SITES]);
    return {
        list,
        /** Adds the site of `url` (the server checks it again and stores sites, not URLs). */
        async add(url: string): Promise<BrowserSiteAdded> {
            const checked = validateBrowserApprovalUrl(url);
            if (checked.site === undefined) {throw new Error(checked.error);}
            const before = await list();
            if (before.includes(checked.site)) {return { site: checked.site, added: false, sites: before };}
            return { site: checked.site, added: true, sites: await write([...before, checked.site]) };
        },
        /** The sites left, or null when the site was not listed. */
        async remove(site: string): Promise<string[] | null> {
            const before = await list();
            const normalized = site.trim().toLowerCase();
            if (!before.includes(normalized)) {return null;}
            return write(before.filter(s => s !== normalized));
        },
    };
}
