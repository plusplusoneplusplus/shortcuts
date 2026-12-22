/**
 * Language-server definitions, run natively (`rust/core/src/language_servers/`):
 * the built-in presets, the definition schema, file-pattern matching, server
 * selection, project roots, workspace search paths and workspace language
 * detection. Was coc's `server/language-servers/{presets,definition-schema,
 * file-match,selection,search-paths,detection}.ts`; the answers are the same.
 *
 * Definitions cross the boundary as JSON text, so key order and free-form
 * values (`initializationOptions`, `settings`) come back as they went in.
 * Selection answers indexes, so callers get their own definition objects
 * back. This file only adapts shapes: it fills in `process.cwd()`,
 * `process.platform`, `process.env` and `os.homedir()` where the TypeScript
 * read them, and checks existence through an injected callback when a
 * caller passes one.
 */

import * as os from 'node:os';

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** JSON value accepted for initialization options and server settings. */
export type LanguageServerJsonValue =
    | string
    | number
    | boolean
    | null
    | LanguageServerJsonValue[]
    | { [key: string]: LanguageServerJsonValue };

/**
 * Language-neutral description of a standard LSP server. Language-specific
 * details (executable resolution, language-id mapping, settings) live in the
 * definition itself so shared editor and transport code stays generic.
 */
export interface LanguageServerDefinition {
    /** Stable identifier, unique within a workspace. */
    id: string;
    /** Human-readable name shown in settings and status. */
    displayName: string;
    /** LSP language ids this server serves, e.g. `['typescript', 'typescriptreact']`. */
    languageIds: string[];
    /** Glob patterns matched against the workspace-relative file path. */
    filePatterns: string[];
    /** Executable name or absolute path. Never a shell command line. */
    command: string;
    /** Structured argument vector. Passed to the process without a shell. */
    args: string[];
    /** File names that mark a project root, most specific first. */
    rootMarkers: string[];
    /** Maps a lowercase file extension (with dot) to an LSP language id. */
    extensionLanguageIds?: Record<string, string>;
    /** Sent in the LSP `initialize` request. */
    initializationOptions?: LanguageServerJsonValue;
    /** Sent in `workspace/didChangeConfiguration`. */
    settings?: LanguageServerJsonValue;
    /** Higher wins when several definitions match one document. Defaults to 0. */
    priority?: number;
    /** Process identity boundary. Defaults to one process per editing session and root. */
    sessionScope?: 'editing-session' | 'workspace';
    /** Maximum live processes for this definition in one workspace. */
    maxSessions?: number;
    /** Per-request timeout for this definition. */
    requestTimeoutMs?: number;
    /** Stop an unreferenced process after this idle interval. */
    idleTimeoutMs?: number;
    /**
     * Whether a workspace-wide symbol query (Go To All) starts this server.
     * Defaults to true. False for servers with no useful workspace symbols.
     */
    workspaceSymbols?: boolean;
    /** True for definitions shipped with CoC. Built-ins can be overridden, not deleted. */
    builtIn?: boolean;
}

/** A single field-level validation failure, addressed by dotted path. */
export interface LanguageServerDefinitionError {
    /** Dotted field path, e.g. `args.1` or `command`. */
    field: string;
    message: string;
}

export type LanguageServerDefinitionValidation =
    | { ok: true; definition: LanguageServerDefinition }
    | { ok: false; errors: LanguageServerDefinitionError[] };

/** The slice of the addon this capability needs. */
export interface NativeLanguageServersAddon {
    normalizeLanguageServerPath: typeof Bindings.normalizeLanguageServerPath;
    languageServerFileExtension: typeof Bindings.languageServerFileExtension;
    matchesLanguageServerPattern: typeof Bindings.matchesLanguageServerPattern;
    bestLanguageServerPattern: typeof Bindings.bestLanguageServerPattern;
    languageServerPatternSpecificity: typeof Bindings.languageServerPatternSpecificity;
    selectLanguageServersForFile: typeof Bindings.selectLanguageServersForFile;
    selectLanguageServersForWorkspace: typeof Bindings.selectLanguageServersForWorkspace;
    resolveLanguageServerLanguageId: typeof Bindings.resolveLanguageServerLanguageId;
    languageServerRootProbes: typeof Bindings.languageServerRootProbes;
    resolveLanguageServerRoot: typeof Bindings.resolveLanguageServerRoot;
    languageServerBuiltInDefinitions: typeof Bindings.languageServerBuiltInDefinitions;
    languageServerToolchainPresetIds: typeof Bindings.languageServerToolchainPresetIds;
    mergeLanguageServerDefinitions: typeof Bindings.mergeLanguageServerDefinitions;
    validateLanguageServerDefinitionJson: typeof Bindings.validateLanguageServerDefinitionJson;
    validateLanguageServerDefinitionsJson: typeof Bindings.validateLanguageServerDefinitionsJson;
    validateLanguageServerSearchPaths: typeof Bindings.validateLanguageServerSearchPaths;
    languageServerPathEntry: typeof Bindings.languageServerPathEntry;
    detectLanguageServerLanguages: typeof Bindings.detectLanguageServerLanguages;
    languageServerDetectionLimits: typeof Bindings.languageServerDetectionLimits;
}

const REQUIRED: readonly (keyof NativeLanguageServersAddon)[] = [
    'normalizeLanguageServerPath',
    'languageServerFileExtension',
    'matchesLanguageServerPattern',
    'bestLanguageServerPattern',
    'languageServerPatternSpecificity',
    'selectLanguageServersForFile',
    'selectLanguageServersForWorkspace',
    'resolveLanguageServerLanguageId',
    'languageServerRootProbes',
    'resolveLanguageServerRoot',
    'languageServerBuiltInDefinitions',
    'languageServerToolchainPresetIds',
    'mergeLanguageServerDefinitions',
    'validateLanguageServerDefinitionJson',
    'validateLanguageServerDefinitionsJson',
    'validateLanguageServerSearchPaths',
    'languageServerPathEntry',
    'detectLanguageServerLanguages',
    'languageServerDetectionLimits',
];

function isLanguageServersAddon(addon: unknown): addon is NativeLanguageServersAddon {
    const candidate = addon as Record<string, unknown> | null;
    return !!candidate && REQUIRED.every((name) => typeof candidate[name] === 'function');
}

let cached: NativeLanguageServersAddon | undefined;

/** Required language-server capability; a missing or stale addon is a hard error. */
export function loadNativeLanguageServers(): NativeLanguageServersAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isLanguageServersAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the language servers capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** `JSON.stringify` for an unknown value, with `undefined` read as `null`. */
const toJson = (value: unknown): string => JSON.stringify(value) ?? 'null';

// ------------------------------------------------------------- file matching

/**
 * Convert a workspace-relative path to the POSIX form used for matching.
 * File identity is resolved separately on the owning filesystem.
 */
export function normalizeRelativePath(filePath: string): string {
    return loadNativeLanguageServers().normalizeLanguageServerPath(filePath);
}

/** Lowercase extension including the dot, or `''` when the file has none. */
export function fileExtension(filePath: string): string {
    return loadNativeLanguageServers().languageServerFileExtension(filePath);
}

/**
 * True when the workspace-relative path matches the glob pattern: `**`
 * (any number of path segments), `*` (a run inside one segment), `?` (one
 * character inside one segment) and `{a,b}` alternation; everything else is
 * literal.
 */
export function matchesPattern(pattern: string, filePath: string): boolean {
    return loadNativeLanguageServers().matchesLanguageServerPattern(pattern, filePath);
}

/**
 * Most specific matching pattern, or `undefined` when none match. Specificity
 * is the pattern's literal length, so `**\/*.test.ts` beats `**\/*.ts`.
 */
export function bestMatchingPattern(patterns: string[], filePath: string): string | undefined {
    return loadNativeLanguageServers().bestLanguageServerPattern(patterns, filePath) ?? undefined;
}

/** Count of literal (non-wildcard) characters in a pattern. */
export function patternSpecificity(pattern: string): number {
    return loadNativeLanguageServers().languageServerPatternSpecificity(pattern);
}

// ----------------------------------------------------------------- selection

type Selectable = Pick<LanguageServerDefinition, 'id' | 'filePatterns' | 'priority'>;

const candidatesOf = (definitions: readonly Selectable[]): Bindings.LanguageServerSelectionCandidate[] =>
    definitions.map(({ id, filePatterns, priority }) => ({ id, filePatterns, priority: priority ?? undefined }));

/**
 * Every server that claims a document, in deterministic preference order:
 * highest priority, then the most specific matching pattern, then the
 * smallest id.
 */
export function selectDefinitionsForFile<T extends Selectable>(definitions: T[], relativePath: string): T[] {
    return loadNativeLanguageServers()
        .selectLanguageServersForFile(candidatesOf(definitions), relativePath)
        .map((index) => definitions[index]);
}

/**
 * Every server, in the same preference order, for a query that names no
 * document at all (the Go To All palette asking a workspace-wide question).
 * A workspace symbol query is not about one file, so file patterns play no
 * part.
 */
export function selectDefinitionsForWorkspace<T extends Selectable>(definitions: T[]): T[] {
    return loadNativeLanguageServers()
        .selectLanguageServersForWorkspace(candidatesOf(definitions))
        .map((index) => definitions[index]);
}

/** Preferred server for call sites that intentionally consume one definition. */
export function selectDefinitionForFile<T extends Selectable>(definitions: T[], relativePath: string): T | undefined {
    return selectDefinitionsForFile(definitions, relativePath)[0];
}

/**
 * LSP language id for a document, from the definition's extension map with the
 * first declared language id as the fallback.
 */
export function resolveLanguageId(
    definition: Pick<LanguageServerDefinition, 'languageIds' | 'extensionLanguageIds'>,
    relativePath: string,
): string {
    return loadNativeLanguageServers().resolveLanguageServerLanguageId(
        definition.languageIds,
        definition.extensionLanguageIds,
        relativePath,
    ) ?? (undefined as unknown as string);
}

/** True when the definition claims the file. */
export function definitionMatchesFile(definition: Pick<LanguageServerDefinition, 'filePatterns'>, relativePath: string): boolean {
    return bestMatchingPattern(definition.filePatterns, relativePath) !== undefined;
}

/**
 * Nearest ancestor directory of the file that holds a root marker, bounded by
 * the workspace root. Falls back to the workspace root when nothing matches.
 *
 * `exists` is injectable so tests do not need a real tree; without it the
 * markers are checked on disk natively.
 */
export function resolveServerRoot(
    definition: Pick<LanguageServerDefinition, 'rootMarkers'>,
    workspaceRoot: string,
    relativePath: string,
    exists?: (candidate: string) => boolean,
): string {
    const native = loadNativeLanguageServers();
    if (!exists) {
        return native.resolveLanguageServerRoot(definition.rootMarkers, workspaceRoot, relativePath, process.cwd());
    }
    const walk = native.languageServerRootProbes(definition.rootMarkers, workspaceRoot, relativePath, process.cwd());
    return walk.probes.find((probe) => exists(probe.candidate))?.dir ?? walk.root;
}

// ------------------------------------------------------------------- presets

let builtIns: LanguageServerDefinition[] | undefined;
let toolchainIds: string[] | undefined;

function presets(): LanguageServerDefinition[] {
    builtIns ??= JSON.parse(loadNativeLanguageServers().languageServerBuiltInDefinitions()) as LanguageServerDefinition[];
    return builtIns;
}

/**
 * Definitions shipped with CoC, in preset order: TypeScript, Rust, Python,
 * clangd, the `coc-symbols` index, then the toolchain presets. Callers must
 * not mutate the returned objects.
 */
export function builtInLanguageServerDefinitions(): LanguageServerDefinition[] {
    return [...presets()];
}

/** The built-in preset with this id. Throws for an id CoC does not ship. */
export function languageServerPreset(id: string): LanguageServerDefinition {
    const preset = presets().find((definition) => definition.id === id);
    if (!preset) throw new Error(`Unknown language-server preset "${id}"`);
    return preset;
}

/**
 * Presets whose server is found on the host rather than bundled (Go, C#,
 * Java, Kotlin, Swift, Ruby, PHP, Shell, YAML, Lua, Terraform, Zig).
 */
export function toolchainLanguageServerPresets(): LanguageServerDefinition[] {
    toolchainIds ??= loadNativeLanguageServers().languageServerToolchainPresetIds();
    return toolchainIds.map(languageServerPreset);
}

/**
 * Merge built-in presets with workspace-configured definitions. A workspace
 * definition sharing a preset's id overrides its runtime and project configuration.
 */
export function mergeWithBuiltIns(configured: LanguageServerDefinition[]): LanguageServerDefinition[] {
    return JSON.parse(loadNativeLanguageServers().mergeLanguageServerDefinitions(toJson(configured))) as LanguageServerDefinition[];
}

// ---------------------------------------------------------------- validation

/**
 * Validate one definition, returning either the normalized value or every
 * field-level error so settings can highlight the offending inputs and keep
 * the last valid configuration.
 */
export function validateLanguageServerDefinition(raw: unknown): LanguageServerDefinitionValidation {
    return JSON.parse(loadNativeLanguageServers().validateLanguageServerDefinitionJson(toJson(raw))) as LanguageServerDefinitionValidation;
}

/**
 * Validate a list of definitions. Duplicate ids are reported against the later
 * entry so the first definition of an id stays usable.
 */
export function validateLanguageServerDefinitions(raw: unknown): {
    definitions: LanguageServerDefinition[];
    errors: LanguageServerDefinitionError[];
} {
    return JSON.parse(loadNativeLanguageServers().validateLanguageServerDefinitionsJson(toJson(raw))) as {
        definitions: LanguageServerDefinition[];
        errors: LanguageServerDefinitionError[];
    };
}

// -------------------------------------------------------------- search paths

export const MAX_SEARCH_PATHS = 32;
export const MAX_SEARCH_PATH_LENGTH = 1024;

export interface SearchPathPlatform {
    platform?: NodeJS.Platform;
}

export interface LanguageServerEnvOptions extends SearchPathPlatform {
    /** Inherited environment. Defaults to `process.env`. */
    env?: NodeJS.ProcessEnv;
    /** Home folder used to expand `~`. Defaults to `os.homedir()`. */
    homeDir?: string;
}

/**
 * Validates and normalizes a stored or submitted list. Each entry must be an
 * absolute folder for the owning host or start with `~`. Entries are trimmed
 * and duplicates are dropped. Errors are addressed by index.
 */
export function validateSearchPaths(
    raw: unknown,
    options: SearchPathPlatform = {},
): { searchPaths: string[]; errors: LanguageServerDefinitionError[] } {
    const win32 = (options.platform ?? process.platform) === 'win32';
    return JSON.parse(loadNativeLanguageServers().validateLanguageServerSearchPaths(toJson(raw), win32)) as {
        searchPaths: string[];
        errors: LanguageServerDefinitionError[];
    };
}

/**
 * Environment for discovery and server processes. Returns `undefined` when
 * the workspace adds nothing, so callers inherit the environment unchanged.
 *
 * The PATH key keeps the inherited spelling (`Path` on Windows). Inherited
 * PATH entries follow the configured ones, and a missing inherited PATH yields
 * just the configured folders.
 */
export function buildLanguageServerEnv(
    searchPaths: readonly string[] | undefined,
    options: LanguageServerEnvOptions = {},
): NodeJS.ProcessEnv | undefined {
    if (!searchPaths || searchPaths.length === 0) {
        return undefined;
    }
    const baseEnv = options.env ?? process.env;
    const entry = loadNativeLanguageServers().languageServerPathEntry(
        [...searchPaths],
        (options.platform ?? process.platform) === 'win32',
        Object.keys(baseEnv).map((key) => ({ key, value: baseEnv[key] })),
        options.homeDir ?? os.homedir(),
    );
    return entry ? { ...baseEnv, [entry.key]: entry.value } : undefined;
}

// ----------------------------------------------------------------- detection

/** Directories that never say anything about the languages a repo is written in. */
export const DETECTION_EXCLUDED_DIRECTORIES: readonly string[] = [
    'node_modules',
    '.git',
    'target',
    'dist',
    'build',
    '__pycache__',
    '.venv',
];

/** Directory levels below the workspace root the fallback scan descends. */
export const DETECTION_MAX_DEPTH = 3;

/** Upper bound on entries the fallback scan reads, so a huge repo cannot stall a read. */
export const DETECTION_MAX_ENTRIES = 5000;

export interface DetectLanguagesOptions {
    /** Presets to consider. Defaults to all built-ins. */
    definitions?: Pick<LanguageServerDefinition, 'id' | 'rootMarkers' | 'filePatterns'>[];
    maxDepth?: number;
    maxEntries?: number;
}

/** Built-in definitions considered by workspace discovery. */
export function detectableLanguageServerDefinitions(): LanguageServerDefinition[] {
    return builtInLanguageServerDefinitions();
}

/**
 * Ids of the presets this workspace appears to use, in preset order.
 *
 * A preset matches when one of its root markers sits at the workspace root, or
 * (for presets no marker claimed) when a bounded breadth-first scan finds a
 * file its `filePatterns` match. Detection never checks whether the server
 * binary is installed.
 */
export function detectWorkspaceLanguages(workspaceRoot: string, options: DetectLanguagesOptions = {}): string[] {
    const definitions = options.definitions ?? detectableLanguageServerDefinitions();
    return loadNativeLanguageServers().detectLanguageServerLanguages(
        workspaceRoot,
        definitions.map(({ id, rootMarkers, filePatterns }) => ({ id, rootMarkers, filePatterns })),
        options.maxDepth,
        options.maxEntries,
    );
}
