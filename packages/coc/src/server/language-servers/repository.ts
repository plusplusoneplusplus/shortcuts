import * as fs from 'fs';
import * as path from 'path';
import { getRepoDataPath } from '../paths';
import { validateLanguageServerDefinitions } from './definition-schema';
import { mergeWithBuiltIns } from './presets';
import { validateSearchPaths } from './search-paths';
import type { LanguageServerDefinition, LanguageServerDefinitionError } from './types';

/** Name of the language-server configuration file within a repo's data directory. */
export const LANGUAGE_SERVERS_FILE_NAME = 'language-servers.json';

/**
 * Per-workspace language-server configuration. Only configuration is persisted:
 * open buffers, diagnostics, and connections stay in memory.
 */
export interface LanguageServerConfig {
    /** Workspace definitions. An entry sharing a preset id overrides that preset. */
    definitions: LanguageServerDefinition[];
    /**
     * Extra executable folders placed before the inherited PATH for discovery
     * and server processes. Omitted when the workspace adds none.
     */
    searchPaths?: string[];
    /**
     * Definition ids this workspace turned off. Every other definition stays
     * available. Omitted when the workspace turns none off.
     */
    disabled?: string[];
}

export type LanguageServerConfigReadStatus = 'ok' | 'missing' | 'invalid';

export interface LanguageServerConfigWarning {
    filePath: string;
    kind: 'invalid-json' | 'invalid-shape' | 'invalid-definition' | 'invalid-search-path' | 'invalid-disabled';
    message: string;
}

export interface LanguageServerConfigReadResult {
    value: LanguageServerConfig;
    status: LanguageServerConfigReadStatus;
    warnings: LanguageServerConfigWarning[];
}

export type LanguageServerConfigWriteResult =
    | { ok: true; config: LanguageServerConfig }
    | { ok: false; errors: LanguageServerDefinitionError[] };

export interface LanguageServerConfigChangedEvent {
    workspaceId: string;
    config: LanguageServerConfig;
}

const listeners = new Set<(event: LanguageServerConfigChangedEvent) => void>();

/**
 * Subscribe to configuration changes so a running session can be replaced.
 * Returns an unsubscribe function.
 */
export function onLanguageServerConfigChanged(
    listener: (event: LanguageServerConfigChangedEvent) => void,
): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function emitChanged(event: LanguageServerConfigChangedEvent): void {
    for (const listener of listeners) {
        try { listener(event); } catch { /* config listeners are non-fatal */ }
    }
}

function emptyConfig(): LanguageServerConfig {
    return { definitions: [] };
}

export function getLanguageServerConfigPath(dataDir: string, workspaceId: string): string {
    return getRepoDataPath(dataDir, workspaceId, LANGUAGE_SERVERS_FILE_NAME);
}

/**
 * A missing file is not a warning — it means language support was never
 * configured. A corrupt file yields the built-in defaults plus a warning. Individual
 * invalid definitions are dropped with a warning while the valid ones survive.
 */
export function readLanguageServerConfigWithStatus(
    dataDir: string,
    workspaceId: string,
): LanguageServerConfigReadResult {
    const filePath = getLanguageServerConfigPath(dataDir, workspaceId);
    try {
        if (!fs.existsSync(filePath)) {
            return { value: emptyConfig(), status: 'missing', warnings: [] };
        }
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            return invalidRead(filePath, 'invalid-shape', 'Language server config must contain a JSON object');
        }
        const obj = parsed as Record<string, unknown>;
        const warnings: LanguageServerConfigWarning[] = [];

        let definitions: LanguageServerDefinition[] = [];
        if (obj.definitions !== undefined) {
            const result = validateLanguageServerDefinitions(obj.definitions);
            definitions = result.definitions;
            for (const error of result.errors) {
                warnings.push({
                    filePath,
                    kind: 'invalid-definition',
                    message: error.field ? `${error.field}: ${error.message}` : error.message,
                });
            }
        }

        let searchPaths: string[] = [];
        if (obj.searchPaths !== undefined) {
            const result = validateSearchPaths(obj.searchPaths);
            searchPaths = result.searchPaths;
            for (const error of result.errors) {
                warnings.push({
                    filePath,
                    kind: 'invalid-search-path',
                    message: `searchPaths${error.field ? `.${error.field}` : ''}: ${error.message}`,
                });
            }
        }

        let disabled: string[] = [];
        if (obj.disabled !== undefined) {
            const result = validateDisabledIds(obj.disabled);
            disabled = result.disabled;
            for (const error of result.errors) {
                warnings.push({
                    filePath,
                    kind: 'invalid-disabled',
                    message: `disabled${error.field ? `.${error.field}` : ''}: ${error.message}`,
                });
            }
        }

        return {
            value: withOptionalLists({ definitions }, searchPaths, disabled),
            status: 'ok',
            warnings,
        };
    } catch (err) {
        return invalidRead(filePath, 'invalid-json', getErrorMessage(err));
    }
}

/** Returns the built-in default configuration when the file is missing or unreadable. */
export function readLanguageServerConfig(dataDir: string, workspaceId: string): LanguageServerConfig {
    return readLanguageServerConfigWithStatus(dataDir, workspaceId).value;
}

/**
 * Validate and persist atomically (write-then-rename). Any field-level error
 * aborts the whole write, so the last valid configuration stays on disk.
 */
export function writeLanguageServerConfig(
    dataDir: string,
    workspaceId: string,
    config: LanguageServerConfig,
): LanguageServerConfigWriteResult {
    const { definitions, errors: definitionErrors } = validateLanguageServerDefinitions(config.definitions ?? []);
    const { searchPaths, errors: searchPathErrors } = validateSearchPaths(config.searchPaths ?? []);
    const { disabled, errors: disabledErrors } = validateDisabledIds(config.disabled ?? []);
    const errors = [
        ...definitionErrors.map((e) => ({ ...e, field: `definitions.${e.field}` })),
        ...searchPathErrors.map((e) => ({ ...e, field: e.field ? `searchPaths.${e.field}` : 'searchPaths' })),
        ...disabledErrors.map((e) => ({ ...e, field: e.field ? `disabled.${e.field}` : 'disabled' })),
    ];
    if (errors.length > 0) {
        return { ok: false, errors };
    }
    const validated = withOptionalLists({ definitions }, searchPaths, disabled);
    const filePath = getLanguageServerConfigPath(dataDir, workspaceId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(validated, null, 2), 'utf-8');
    fs.renameSync(tmpPath, filePath);
    emitChanged({ workspaceId, config: validated });
    return { ok: true, config: validated };
}

/**
 * The definitions a workspace may actually start: presets layered with
 * workspace overrides, minus the ones it turned off. Built-ins are available
 * even without a saved config.
 */
export function resolveLanguageServerDefinitions(
    dataDir: string,
    workspaceId: string,
): LanguageServerDefinition[] {
    return resolveLanguageServerDefinitionsFromConfig(readLanguageServerConfig(dataDir, workspaceId));
}

/** Resolves startable definitions from an already-read workspace config. */
export function resolveLanguageServerDefinitionsFromConfig(
    config: LanguageServerConfig,
): LanguageServerDefinition[] {
    const disabled = new Set(config.disabled ?? []);
    return mergeWithBuiltIns(config.definitions).filter((definition) => !disabled.has(definition.id));
}

/**
 * Validates a list of definition ids to turn off. Ids that name no
 * definition are kept: a custom definition may be added back later, and an
 * unknown id disables nothing.
 */
export function validateDisabledIds(raw: unknown): { disabled: string[]; errors: LanguageServerDefinitionError[] } {
    if (!Array.isArray(raw)) {
        return { disabled: [], errors: [{ field: '', message: 'Disabled servers must be a list of ids' }] };
    }
    const disabled: string[] = [];
    const errors: LanguageServerDefinitionError[] = [];
    raw.forEach((entry, index) => {
        if (typeof entry !== 'string' || !DISABLED_ID_PATTERN.test(entry)) {
            errors.push({ field: String(index), message: 'Must be a language server id' });
        } else if (!disabled.includes(entry)) {
            disabled.push(entry);
        }
    });
    return { disabled, errors };
}

/** Same shape as a definition id (see `definition-schema.ts`). */
const DISABLED_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

function withOptionalLists(
    config: LanguageServerConfig,
    searchPaths: string[],
    disabled: string[],
): LanguageServerConfig {
    return {
        ...config,
        ...(searchPaths.length > 0 ? { searchPaths } : {}),
        ...(disabled.length > 0 ? { disabled } : {}),
    };
}

function invalidRead(
    filePath: string,
    kind: LanguageServerConfigWarning['kind'],
    message: string,
): LanguageServerConfigReadResult {
    return {
        value: emptyConfig(),
        status: 'invalid',
        warnings: [{ filePath, kind, message }],
    };
}

function getErrorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
