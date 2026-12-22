/**
 * Repo-scoped language-server configuration, served over ExtensionService
 * (GetLanguageServers, UpdateLanguageServers, InstallLanguageServer,
 * RetryLanguageServer in rpc/language-server-extensions.ts).
 *
 * Configuration is the only persisted state: open buffers, diagnostics, and
 * connections stay in memory. This stays language-neutral — nothing here
 * knows that TypeScript ships as a preset.
 */

import {
    builtInLanguageServerDefinitions,
    installableDefinitionIds,
    mergeWithBuiltIns,
    type LanguageServerDefinition,
} from '@plusplusoneplusplus/coc-native';
import { getActiveLanguageServerManager } from './active';
import { installLanguageServer } from './installer';
import type { LanguageServerManager } from './manager';
import type { LanguageServerConfig } from './repository';
import {
    readLanguageServerConfigWithStatus,
    resolveLanguageServerDefinitionsFromConfig,
    writeLanguageServerConfig,
} from './repository';

/** Body of a read response: stored config plus what the workspace would start. */
export interface LanguageServerConfigResponse {
    /** Definitions as stored for this workspace, without preset layering. */
    definitions: LanguageServerDefinition[];
    /** Presets layered with workspace overrides — what settings should render. */
    effective: LanguageServerDefinition[];
    /** Definitions available for lazy activation. */
    startable: LanguageServerDefinition[];
    /** Workspace executable folders placed before the inherited PATH. */
    searchPaths: string[];
    /** Definition ids this workspace turned off. */
    disabled: string[];
    /** Definition ids CoC can install on this host with one click. */
    installable: string[];
    status: 'ok' | 'missing' | 'invalid';
    warnings: { kind: string; message: string }[];
    runtimes: Array<{
        sessionId: string;
        definitionId: string;
        displayName: string;
        projectRoot: string;
        status: ReturnType<LanguageServerManager['listStates']>[number]['status'];
        detail?: string;
        runtime?: string;
        recoveryCommand?: string;
        lastAttemptAt?: string;
    }>;
}

async function buildResponse(
    dataDir: string,
    workspaceId: string,
    manager = getActiveLanguageServerManager(),
): Promise<LanguageServerConfigResponse> {
    const { value, status, warnings } = readLanguageServerConfigWithStatus(dataDir, workspaceId);
    const effective = mergeWithBuiltIns(value.definitions);
    const presetCommands = new Map(builtInLanguageServerDefinitions().map((preset) => [preset.id, preset.command]));
    // Only a preset that still runs its own command can use CoC's install.
    const installable = installableDefinitionIds().filter((id) =>
        effective.some((definition) => definition.id === id && definition.command === presetCommands.get(id)));
    return {
        definitions: value.definitions,
        effective,
        startable: resolveLanguageServerDefinitionsFromConfig(value),
        searchPaths: value.searchPaths ?? [],
        disabled: value.disabled ?? [],
        installable,
        status,
        // The on-disk path is a server detail and stays out of the browser payload.
        warnings: warnings.map(({ kind, message }) => ({ kind, message })),
        runtimes: (manager?.listStates(workspaceId) ?? []).map((runtime) => ({
            sessionId: runtime.sessionId,
            definitionId: runtime.definitionId,
            displayName: runtime.displayName,
            projectRoot: runtime.projectRoot,
            status: runtime.status,
            detail: runtime.detail,
            runtime: runtime.runtime,
            recoveryCommand: runtime.recoveryCommand,
            lastAttemptAt: runtime.lastAttemptAt,
        })),
    };
}

export interface LanguageServerFieldError {
    field: string;
    message: string;
}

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
        readonly rejection?: { errors: LanguageServerFieldError[]; config: Required<LanguageServerConfigPatch> },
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
    getManager: () => LanguageServerManager | undefined = getActiveLanguageServerManager,
): LanguageServerOps {
    return {
        get: (repoId) => buildResponse(dataDir, repoId, getManager()),

        async save(repoId, patch, mode) {
            // A field-level error aborts the whole write, so the last valid
            // configuration survives an invalid submission.
            const stored = readLanguageServerConfigWithStatus(dataDir, repoId).value;
            const base: LanguageServerConfig = mode === 'patch' ? stored : { definitions: [] };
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
            return buildResponse(dataDir, repoId, getManager());
        },

        async install(repoId, definitionId) {
            if (!definitionId) throw new LanguageServerOpError('invalid', 'definitionId is required');
            const before = await buildResponse(dataDir, repoId, getManager());
            if (!before.installable.includes(definitionId)) {
                throw new LanguageServerOpError('invalid', 'CoC cannot install this language server on this machine');
            }
            const result = await installLanguageServer(dataDir, definitionId);
            if (!result.ok) throw new LanguageServerOpError('failed', result.message);
            const manager = getManager();
            if (manager) {
                for (const state of manager.listStates(repoId)) {
                    if (state.definitionId === definitionId && state.status !== 'ready' && state.status !== 'indexing') {
                        await manager.retry(repoId, state.sessionId);
                    }
                }
            }
            return buildResponse(dataDir, repoId, manager);
        },

        async retry(repoId, sessionId) {
            if (!sessionId) throw new LanguageServerOpError('invalid', 'sessionId is required');
            const manager = getManager();
            if (!manager) throw new LanguageServerOpError('unavailable', 'Language-server runtime is unavailable');
            if (!await manager.retry(repoId, sessionId)) {
                throw new LanguageServerOpError('not-found', 'Language-server session was not found');
            }
            return buildResponse(dataDir, repoId, manager);
        },
    };
}
