/**
 * Workspace-scoped REST API for language-server configuration.
 *
 * Configuration is the only persisted state: open buffers, diagnostics, and
 * connections stay in memory. Routes stay language-neutral — nothing here
 * knows that TypeScript ships as a preset.
 */

import { sendJSON } from '../core/api-handler';
import { parseBodyOrReject } from '../shared/handler-utils';
import type { Route } from '../types';
import { getActiveLanguageServerManager } from './active';
import { installableDefinitionIds, installLanguageServer } from './installer';
import type { LanguageServerManager } from './manager';
import { builtInLanguageServerDefinitions, mergeWithBuiltIns } from './presets';
import type { LanguageServerConfig } from './repository';
import {
    readLanguageServerConfigWithStatus,
    resolveLanguageServerDefinitionsFromConfig,
    writeLanguageServerConfig,
} from './repository';
import type { LanguageServerDefinition } from './types';

/** Body of a read response: stored config plus what the workspace would start. */
interface LanguageServerConfigResponse {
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

/**
 * Mutates the `routes` array in-place.
 *
 * @param dataDir - Resolved CoC data directory; config lives under
 *   `repos/<workspaceId>/language-servers.json`.
 */
export function registerLanguageServerRoutes(
    routes: Route[],
    dataDir: string,
    getManager: () => LanguageServerManager | undefined = getActiveLanguageServerManager,
): void {
    // ------------------------------------------------------------------
    // GET /api/workspaces/:id/language-servers — Read the workspace config
    // ------------------------------------------------------------------
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/language-servers$/,
        handler: async (_req, res, match) => {
            const workspaceId = decodeURIComponent(match![1]);
            sendJSON(res, 200, await buildResponse(dataDir, workspaceId, getManager()));
        },
    });

    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/language-servers\/retry$/,
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) {
                return;
            }
            const workspaceId = decodeURIComponent(match![1]);
            const sessionId = typeof body === 'object' && body !== null && !Array.isArray(body)
                ? (body as { sessionId?: unknown }).sessionId
                : undefined;
            if (typeof sessionId !== 'string' || !sessionId) {
                return sendJSON(res, 400, { error: 'sessionId is required' });
            }
            const manager = getManager();
            if (!manager) {
                return sendJSON(res, 503, { error: 'Language-server runtime is unavailable' });
            }
            if (!await manager.retry(workspaceId, sessionId)) {
                return sendJSON(res, 404, { error: 'Language-server session was not found' });
            }
            sendJSON(res, 200, await buildResponse(dataDir, workspaceId, manager));
        },
    });

    // ------------------------------------------------------------------
    // POST /api/workspaces/:id/language-servers/install — Install a missing
    // toolchain server into CoC's data folder, then retry this workspace's
    // sessions of it. Runs only on a person's request.
    // ------------------------------------------------------------------
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/language-servers\/install$/,
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) {
                return;
            }
            const workspaceId = decodeURIComponent(match![1]);
            const definitionId = typeof body === 'object' && body !== null && !Array.isArray(body)
                ? (body as { definitionId?: unknown }).definitionId
                : undefined;
            if (typeof definitionId !== 'string' || !definitionId) {
                return sendJSON(res, 400, { error: 'definitionId is required' });
            }
            const before = await buildResponse(dataDir, workspaceId, getManager());
            if (!before.installable.includes(definitionId)) {
                return sendJSON(res, 400, { error: 'CoC cannot install this language server on this machine' });
            }
            const result = await installLanguageServer(dataDir, definitionId);
            if (!result.ok) {
                return sendJSON(res, 500, { error: result.message });
            }
            const manager = getManager();
            if (manager) {
                for (const state of manager.listStates(workspaceId)) {
                    if (state.definitionId === definitionId && state.status !== 'ready' && state.status !== 'indexing') {
                        await manager.retry(workspaceId, state.sessionId);
                    }
                }
            }
            sendJSON(res, 200, await buildResponse(dataDir, workspaceId, manager));
        },
    });

    // ------------------------------------------------------------------
    // PUT /api/workspaces/:id/language-servers — Replace the workspace config
    // ------------------------------------------------------------------
    routes.push({
        method: 'PUT',
        pattern: /^\/api\/workspaces\/([^/]+)\/language-servers$/,
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) {
                return;
            }
            const workspaceId = decodeURIComponent(match![1]);
            await save(res, dataDir, workspaceId, body, 'replace', getManager());
        },
    });

    // ------------------------------------------------------------------
    // PATCH /api/workspaces/:id/language-servers — Merge into the config
    // ------------------------------------------------------------------
    routes.push({
        method: 'PATCH',
        pattern: /^\/api\/workspaces\/([^/]+)\/language-servers$/,
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) {
                return;
            }
            const workspaceId = decodeURIComponent(match![1]);
            await save(res, dataDir, workspaceId, body, 'patch', getManager());
        },
    });
}

/**
 * Validate and persist. A `replace` write treats omitted fields as their
 * defaults; a `patch` write leaves them at their stored values.
 *
 * A field-level error aborts the whole write, so the last valid configuration
 * survives an invalid submission and the UI can address errors by field path.
 */
async function save(
    res: Parameters<typeof sendJSON>[0],
    dataDir: string,
    workspaceId: string,
    body: unknown,
    mode: 'replace' | 'patch',
    manager?: LanguageServerManager,
): Promise<void> {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return sendJSON(res, 400, { error: 'Request body must be a JSON object', errors: [] });
    }
    const patch = body as Record<string, unknown>;

    const fieldError = (field: string, message: string): void => sendJSON(res, 400, {
        error: 'Invalid language-server configuration',
        errors: [{ field, message }],
    });
    if (patch.definitions !== undefined && !Array.isArray(patch.definitions)) {
        return fieldError('definitions', 'definitions must be an array');
    }
    if (patch.searchPaths !== undefined && !Array.isArray(patch.searchPaths)) {
        return fieldError('searchPaths', 'searchPaths must be an array');
    }
    if (patch.disabled !== undefined && !Array.isArray(patch.disabled)) {
        return fieldError('disabled', 'disabled must be an array');
    }

    const stored = readLanguageServerConfigWithStatus(dataDir, workspaceId).value;
    const base: LanguageServerConfig = mode === 'patch' ? stored : { definitions: [] };
    const result = writeLanguageServerConfig(dataDir, workspaceId, {
        definitions: (patch.definitions as LanguageServerDefinition[] | undefined) ?? base.definitions,
        searchPaths: (patch.searchPaths as string[] | undefined) ?? base.searchPaths,
        disabled: (patch.disabled as string[] | undefined) ?? base.disabled,
    });
    if (!result.ok) {
        return sendJSON(res, 400, {
            error: 'Invalid language-server configuration',
            // Field paths are anchored on the request body so the UI can
            // address the offending input directly.
            errors: result.errors,
            // Echo what remains on disk so the UI can restore the last valid state.
            config: { definitions: stored.definitions, searchPaths: stored.searchPaths ?? [], disabled: stored.disabled ?? [] },
        });
    }
    sendJSON(res, 200, await buildResponse(dataDir, workspaceId, manager));
}
