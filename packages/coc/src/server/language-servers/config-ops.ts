/**
 * Repo-scoped language-server configuration, served over ExtensionService
 * (GetLanguageServers, UpdateLanguageServers, InstallLanguageServer,
 * RetryLanguageServer in rpc/language-server-extensions.ts). The file, its
 * rules, installs and sessions are native; this sequences them.
 */

import {
    installLanguageServer,
    languageServerConfigResponse,
    readLanguageServerConfig,
    writeLanguageServerConfig,
    type LanguageServerConfigResponse,
    type LanguageServerDefinition,
    type LanguageServerDefinitionError,
    type LanguageServerHost,
} from '@plusplusoneplusplus/coc-native';
import { getActiveLanguageServerHost } from './active';

export interface LanguageServerConfigPatch {
    definitions?: LanguageServerDefinition[];
    searchPaths?: string[];
    disabled?: string[];
}

export class LanguageServerOpError extends Error {
    constructor(
        readonly kind: 'invalid' | 'not-found' | 'unavailable' | 'failed',
        message: string,
        /** Field errors and the config still on disk, for a refused write. */
        readonly rejection?: { errors: LanguageServerDefinitionError[]; config: Required<LanguageServerConfigPatch> },
    ) {
        super(message);
    }
}

export interface LanguageServerOps {
    get(repoId: string): Promise<LanguageServerConfigResponse>;
    /** `replace` treats omitted fields as their defaults; `patch` keeps them. */
    save(repoId: string, patch: LanguageServerConfigPatch, mode: 'replace' | 'patch'): Promise<LanguageServerConfigResponse>;
    install(repoId: string, definitionId: string): Promise<LanguageServerConfigResponse>;
    retry(repoId: string, sessionId: string): Promise<LanguageServerConfigResponse>;
}

/**
 * @param dataDir - Resolved CoC data directory; config lives under
 *   `repos/<repoId>/language-servers.json`.
 */
export function createLanguageServerOps(
    dataDir: string,
    getHost: () => LanguageServerHost | undefined = getActiveLanguageServerHost,
): LanguageServerOps {
    const get = async (repoId: string): Promise<LanguageServerConfigResponse> =>
        languageServerConfigResponse(dataDir, repoId, await getHost()?.listStates(repoId) ?? []);

    return {
        get,

        async save(repoId, patch, mode) {
            // A field-level error aborts the whole write, so the last valid
            // configuration survives an invalid submission.
            const stored = readLanguageServerConfig(dataDir, repoId).value;
            const base: LanguageServerConfigPatch = mode === 'patch' ? stored : {};
            const result = writeLanguageServerConfig(dataDir, repoId, {
                definitions: patch.definitions ?? base.definitions,
                searchPaths: patch.searchPaths ?? base.searchPaths,
                disabled: patch.disabled ?? base.disabled,
            });
            if (!result.ok) {
                throw new LanguageServerOpError('invalid', 'Invalid language-server configuration', {
                    errors: result.errors,
                    config: { definitions: stored.definitions, searchPaths: stored.searchPaths ?? [], disabled: stored.disabled ?? [] },
                });
            }
            // The old processes may take seconds to stop; nobody waits for them.
            void getHost()?.configChanged(repoId);
            return get(repoId);
        },

        async install(repoId, definitionId) {
            if (!definitionId) throw new LanguageServerOpError('invalid', 'definitionId is required');
            if (!(await get(repoId)).installable.includes(definitionId)) {
                throw new LanguageServerOpError('invalid', 'CoC cannot install this language server on this machine');
            }
            const failure = await installLanguageServer(dataDir, definitionId);
            if (failure !== undefined) throw new LanguageServerOpError('failed', failure);
            const host = getHost();
            for (const state of await host?.listStates(repoId) ?? []) {
                if (state.definitionId === definitionId && state.status !== 'ready' && state.status !== 'indexing') {
                    await host?.retry(repoId, state.sessionId);
                }
            }
            return get(repoId);
        },

        async retry(repoId, sessionId) {
            if (!sessionId) throw new LanguageServerOpError('invalid', 'sessionId is required');
            const host = getHost();
            if (!host) throw new LanguageServerOpError('unavailable', 'Language-server runtime is unavailable');
            if (!await host.retry(repoId, sessionId)) {
                throw new LanguageServerOpError('not-found', 'Language-server session was not found');
            }
            return get(repoId);
        },
    };
}
