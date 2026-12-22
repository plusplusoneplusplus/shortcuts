import {
    mergeWithBuiltIns,
    normalizeLanguageServerConfig,
    validateLanguageServerConfigForWrite,
    type LanguageServerDefinition,
    type LanguageServerDefinitionError,
} from '@plusplusoneplusplus/coc-native';
import * as fs from 'fs';
import * as path from 'path';
import { getRepoDataPath } from '../paths';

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
        const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        return normalizeLanguageServerConfig(parsed, filePath);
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
    const result = validateLanguageServerConfigForWrite(config);
    if (!result.ok) {
        return { ok: false, errors: result.errors };
    }
    const validated: LanguageServerConfig = result.config;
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
