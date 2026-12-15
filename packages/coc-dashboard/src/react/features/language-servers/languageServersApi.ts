/**
 * Workspace-scoped language-server configuration for the SPA, over the
 * ExtensionService RPCs (GetLanguageServers, UpdateLanguageServers,
 * InstallLanguageServer, RetryLanguageServer).
 *
 * `languageServersApi` routes every call through `getCocClientForWorkspace`,
 * so configuration is read from and written to the host that owns the files —
 * not the host whose page happens to be on screen, and not a repo group's
 * virtual workspace. `languageServersFor(client)` aims at a given owner.
 * Answers keep the old REST shapes (`LanguageServerConfigResponse`).
 */

import { timestampDate } from '@bufbuild/protobuf/wkt';
import { ConnectError } from '@connectrpc/connect';
import { ExtensionService, LanguageServerRejectionSchema, type LanguageServers } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { LanguageServerConfigRejection, LanguageServerConfigResponse, LanguageServerConfigUpdate, LanguageServerDefinition, LanguageServerRuntimeStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { targetOf } from '../../api/notesGit';
import { createRpcClient } from '../../api/rpc';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';

export interface LanguageServersApi {
    get(workspaceId: string): Promise<LanguageServerConfigResponse>;
    /** Replace the config. Omitted fields fall back to the disabled default. */
    replace(workspaceId: string, config: LanguageServerConfigUpdate): Promise<LanguageServerConfigResponse>;
    /** Merge into the stored config. Omitted fields keep their stored values. */
    update(workspaceId: string, config: LanguageServerConfigUpdate): Promise<LanguageServerConfigResponse>;
    install(workspaceId: string, definitionId: string): Promise<LanguageServerConfigResponse>;
    retry(workspaceId: string, sessionId: string): Promise<LanguageServerConfigResponse>;
}

const definitions = (list: readonly unknown[]) => list as unknown as LanguageServerDefinition[];

export function fromLanguageServers(repoId: string, ls: LanguageServers | undefined): LanguageServerConfigResponse {
    return {
        definitions: definitions(ls?.definitions ?? []),
        effective: definitions(ls?.effective ?? []),
        startable: definitions(ls?.startable ?? []),
        searchPaths: ls?.searchPaths ?? [],
        disabled: ls?.disabled ?? [],
        installable: ls?.installable ?? [],
        status: (ls?.status || 'missing') as LanguageServerConfigResponse['status'],
        warnings: (ls?.warnings ?? []).map(({ kind, message }) => ({ kind, message })) as LanguageServerConfigResponse['warnings'],
        runtimes: (ls?.sessions ?? []).map(s => ({
            sessionId: s.id,
            workspaceId: repoId,
            definitionId: s.definitionId,
            displayName: s.displayName,
            projectRoot: s.projectRoot,
            status: s.status as LanguageServerRuntimeStatus,
            ...(s.detail ? { detail: s.detail } : {}),
            ...(s.runtime ? { runtime: s.runtime } : {}),
            ...(s.recoveryCommand ? { recoveryCommand: s.recoveryCommand } : {}),
            ...(s.lastAttemptAt ? { lastAttemptAt: timestampDate(s.lastAttemptAt).toISOString() } : {}),
        })),
    };
}

/** The language-server API of the server behind `client`. */
export function languageServersFor(client: CocClient): LanguageServersApi {
    const rpc = () => createRpcClient(ExtensionService, targetOf(client));
    const save = async (repoId: string, config: LanguageServerConfigUpdate, paths: string[]) => fromLanguageServers(repoId, (await rpc().updateLanguageServers({
        repoId,
        languageServers: {
            definitions: (config.definitions ?? []) as never,
            searchPaths: config.searchPaths ?? [],
            disabled: config.disabled ?? [],
        },
        ...(paths.length ? { updateMask: { paths } } : {}),
    })).languageServers);
    return {
        get: async (repoId) => fromLanguageServers(repoId, (await rpc().getLanguageServers({ repoId })).languageServers),
        replace: (repoId, config) => save(repoId, config, []),
        update(repoId, config) {
            const paths = [
                ...(config.definitions !== undefined ? ['definitions'] : []),
                ...(config.searchPaths !== undefined ? ['search_paths'] : []),
                ...(config.disabled !== undefined ? ['disabled'] : []),
            ];
            // An empty mask would replace the whole config: nothing to change, so read it.
            return paths.length ? save(repoId, config, paths) : this.get(repoId);
        },
        // Installs can take minutes; the RPC has no client-side deadline.
        install: async (repoId, definitionId) =>
            fromLanguageServers(repoId, (await rpc().installLanguageServer({ repoId, definitionId })).languageServers),
        retry: async (repoId, sessionId) =>
            fromLanguageServers(repoId, (await rpc().retryLanguageServer({ repoId, sessionId })).languageServers),
    };
}

export const languageServersApi: LanguageServersApi = {
    get: (ws) => languageServersFor(getCocClientForWorkspace(ws)).get(ws),
    replace: (ws, config) => languageServersFor(getCocClientForWorkspace(ws)).replace(ws, config),
    update: (ws, config) => languageServersFor(getCocClientForWorkspace(ws)).update(ws, config),
    install: (ws, id) => languageServersFor(getCocClientForWorkspace(ws)).install(ws, id),
    retry: (ws, id) => languageServersFor(getCocClientForWorkspace(ws)).retry(ws, id),
};

export type { LanguageServerConfigRejection };

/**
 * Field-level errors from a rejected write, or `null` when the failure was
 * something else. A settings form anchors messages on `errors[].field` and
 * restores `config` as the last valid state.
 */
export function parseLanguageServerRejection(error: unknown): LanguageServerConfigRejection | null {
    if (!(error instanceof ConnectError)) return null;
    const [detail] = error.findDetails(LanguageServerRejectionSchema);
    if (!detail) return null;
    return {
        errors: detail.errors.map(({ field, message }) => ({ field, message })),
        config: { definitions: definitions(detail.definitions), searchPaths: detail.searchPaths },
    };
}
