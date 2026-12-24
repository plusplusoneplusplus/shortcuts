/**
 * Language-server runtime adapters, run natively
 * (`rust/core/src/language_servers/runtimes/`): which executable, arguments,
 * TypeScript library, Python interpreter and project root each built-in
 * preset starts with on this host, and the one-click installer's commands.
 * Was coc's `server/language-servers/{adapters,typescript-adapter,
 * python-adapter,rust-adapter,clangd-adapter,symbols-adapter,
 * toolchain-adapter,installer}.ts`; the answers and texts are the same.
 *
 * Every probe the TypeScript took as an injectable `deps` callback still is
 * one: a probe the caller passes is asked of the caller, the rest run
 * natively. `resolveBundled` (Node's `require.resolve`) and
 * `resolveSymbolsLspBinary` are always answered here. Host paths in a
 * result never belong in a browser payload; labels and notes are safe.
 */

import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

import { resolveServerRoot } from './language-servers';
import type { LanguageServerDefinition, LanguageServerJsonValue as JsonValue } from './language-servers';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { symbolsLspStatus } from './symbols-lsp';

/** Every probe and host fact an adapter may take from its caller. */
export interface LanguageServerRuntimeDeps {
    /** Existence check, injectable so tests need no fixture tree on disk. */
    exists?: (candidate: string) => boolean;
    /** Reads and parses a JSON file, returning undefined when unusable. */
    readJson?: (file: string) => unknown;
    /** Reads a text file (a Cargo or npm manifest), undefined when unreadable. */
    readFile?: (file: string) => string | undefined;
    isExecutable?: (candidate: string) => boolean;
    realpath?: (candidate: string) => string | undefined;
    readDir?: (directory: string) => string[];
    /** Resolves a specifier against CoC's own installation. */
    resolveBundled?: (specifier: string) => string | undefined;
    /** Absolute path of the bundled `coc-symbols-lsp`, if present. */
    resolveSymbolsLspBinary?: () => string | undefined;
    resolveOnPath?: (command: string) => string | undefined;
    runRustupWhich?: (rootPath: string, timeoutMs: number) => string | undefined;
    isRustupProxy?: (candidate: string) => boolean;
    /** Effective environment, including workspace search paths. Defaults to `process.env`. */
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    pathApi?: path.PlatformPath;
    /** Node executable used to run a resolved JavaScript entry point. */
    nodePath?: string;
    homeDir?: string;
    /** CoC data dir: managed installs and the symbol index live beneath it. */
    dataDir?: string;
    /** Workspace whose symbol index a session serves. */
    workspaceId?: string;
}

/** The slice of the addon this capability needs. */
export interface NativeLanguageServerRuntimesAddon {
    languageServerRuntime: typeof Bindings.languageServerRuntime;
}

function isRuntimesAddon(addon: unknown): addon is NativeLanguageServerRuntimesAddon {
    return typeof (addon as Record<string, unknown> | null)?.languageServerRuntime === 'function';
}

let cached: NativeLanguageServerRuntimesAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeLanguageServerRuntimes(): NativeLanguageServerRuntimesAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isRuntimesAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the language server runtimes capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

// `__filename`: this package compiles to CommonJS.
const bundledRequire = createRequire(__filename);

function defaultResolveBundled(specifier: string): string | undefined {
    try {
        return bundledRequire.resolve(specifier);
    } catch {
        return undefined;
    }
}

const PROBES = [
    'exists',
    'readJson',
    'readFile',
    'isExecutable',
    'realpath',
    'readDir',
    'resolveBundled',
    'resolveSymbolsLspBinary',
    'resolveOnPath',
    'runRustupWhich',
    'isRustupProxy',
] as const;

type Probe = (typeof PROBES)[number];
type ProbeFunctions = { [K in Probe]?: (...args: never[]) => unknown };

function context(deps: LanguageServerRuntimeDeps): Record<string, unknown> {
    const env = deps.env ?? process.env;
    return {
        cwd: process.cwd(),
        hostPlatform: process.platform,
        platform: deps.platform ?? process.platform,
        pathWin32: deps.pathApi === undefined ? null : deps.pathApi === path.win32,
        env: {
            path: env.PATH ?? env.Path ?? env.path,
            pathext: env.PATHEXT,
            appdata: env.APPDATA,
            programFiles: env.ProgramFiles,
            programFilesX86: env['ProgramFiles(x86)'],
            gobin: env.GOBIN,
            gopath: env.GOPATH,
            javaHome: env.JAVA_HOME,
        },
        spawnEnv: deps.env
            ? Object.keys(deps.env)
                  .filter((key) => deps.env![key] !== undefined)
                  .map((key) => [key, deps.env![key]])
            : null,
        nodePath: deps.nodePath ?? process.execPath,
        homeDir: deps.homeDir ?? os.homedir(),
        dataDir: deps.dataDir ?? null,
        workspaceId: deps.workspaceId ?? null,
    };
}

function answerProbe(fns: ProbeFunctions, name: Probe, args: string[]): unknown {
    const fn = fns[name] as ((...args: unknown[]) => unknown) | undefined;
    if (!fn) return undefined;
    switch (name) {
        case 'exists':
        case 'isExecutable':
        case 'isRustupProxy':
            return !!fn(args[0]);
        case 'readJson':
            return fn(args[0]);
        case 'readDir': {
            const entries = fn(args[0]);
            return Array.isArray(entries) ? entries.map(String) : entries;
        }
        case 'resolveSymbolsLspBinary':
            return asString(fn());
        case 'runRustupWhich':
            return asString(fn(args[0], Number(args[1])));
        default:
            return asString(fn(args[0]));
    }
}

const asString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/**
 * One adapter question. Probes the caller passed are answered by the caller;
 * an exception from one propagates exactly where the TypeScript let it.
 */
function call<T>(op: string, request: Record<string, unknown>, deps: LanguageServerRuntimeDeps = {}): T {
    const fns: ProbeFunctions = {
        ...deps,
        resolveBundled: deps.resolveBundled ?? defaultResolveBundled,
        resolveSymbolsLspBinary: deps.resolveSymbolsLspBinary ?? (() => symbolsLspStatus().binaryPath),
    };
    const injected = PROBES.filter((name) => typeof fns[name] === 'function');
    let thrown: { error: unknown } | undefined;
    const host = (probe: string): string => {
        const [name, ...args] = JSON.parse(probe) as [Probe, ...string[]];
        try {
            return JSON.stringify({ value: answerProbe(fns, name, args) ?? null });
        } catch (error) {
            thrown = { error };
            return '{"thrown":true}';
        }
    };
    const reply = JSON.parse(
        loadNativeLanguageServerRuntimes().languageServerRuntime(
            op,
            JSON.stringify({ ctx: context(deps), ...request }),
            injected,
            host,
        ),
    ) as { value?: unknown; thrown?: true };
    if (reply.thrown) {
        throw thrown?.error;
    }
    return (reply.value ?? undefined) as T;
}

/** `null` and absent keys back to `undefined`, as the TypeScript returned them. */
const orUndefined = <T>(value: T | null | undefined): T | undefined => value ?? undefined;

// ------------------------------------------------------------------ dispatch

/** What `prepareDefinitionForRoot` applies for a claimed definition. */
export interface PreparedLanguageServerRuntime {
    adapter: 'typescript' | 'rust' | 'python' | 'coc-symbols' | 'clangd' | 'toolchain';
    command: string;
    args: string[];
    initializationOptions?: JsonValue;
    settings?: JsonValue;
    /** The server reports diagnostics only when asked for them. */
    pullDiagnostics?: true;
    /** Variables set on top of the server's environment. */
    envAdd?: [string, string][];
    runtimeLabel: string;
    commandLabel: string;
    notes?: string[];
    recoveryCommand?: string;
}

/**
 * The runtime of the adapter that claims a definition: a built-in preset
 * still pointing at its own command. Undefined for anything else, which
 * starts exactly as configured.
 */
export function prepareLanguageServerRuntime(
    definition: LanguageServerDefinition,
    rootPath: string,
    deps: LanguageServerRuntimeDeps = {},
): PreparedLanguageServerRuntime | undefined {
    return orUndefined(call<PreparedLanguageServerRuntime | null>('prepare', { definition, rootPath }, deps));
}

/** The project root a definition's server starts in for one file. */
export function resolveLanguageServerDefinitionRoot(
    definition: LanguageServerDefinition,
    workspaceRoot: string,
    relativePath: string,
    deps: LanguageServerRuntimeDeps = {},
): string {
    return call<string>('resolveRoot', { definition, workspaceRoot, relativePath }, deps);
}

// ---------------------------------------------------------------- TypeScript

/** Oldest TypeScript the language server is known to drive correctly. */
export const MIN_WORKSPACE_TYPESCRIPT_VERSION = '4.8.0';

/** Where a resolved executable or library came from. */
export type TypeScriptRuntimeOrigin = 'workspace' | 'bundled' | 'path' | 'server-default';

export interface TypeScriptRuntime {
    command: string;
    args: string[];
    server: TypeScriptRuntimeOrigin;
    typescript: TypeScriptRuntimeOrigin;
    typescriptVersion?: string;
    /** Absolute path to the chosen `tsserver.js`. A host path — never sent out. */
    tsserverPath?: string;
    /** Short, user-facing summary with no host paths in it. */
    label: string;
    notes: string[];
}

export type TypeScriptRuntimeDeps = Pick<LanguageServerRuntimeDeps, 'exists' | 'readJson' | 'resolveBundled' | 'nodePath'>;

/**
 * The `typescript-language-server` and TypeScript library for one project
 * root: the workspace's (walking up, so a monorepo package finds the hoisted
 * copy), then CoC's, then PATH. The server runs through Node with its
 * JavaScript entry point, never a `.bin` shim.
 */
export function resolveTypeScriptRuntime(
    definition: LanguageServerDefinition,
    rootPath: string,
    deps: TypeScriptRuntimeDeps = {},
): TypeScriptRuntime {
    return call<TypeScriptRuntime>('typescript.resolve', { definition, rootPath }, deps);
}

/**
 * Applies a resolved runtime. `tsserver.path` is filled in only when the
 * configuration names none, so a user's choice of TypeScript stays.
 */
export function applyTypeScriptRuntime(
    definition: LanguageServerDefinition,
    runtime: TypeScriptRuntime,
): LanguageServerDefinition {
    const prepared: LanguageServerDefinition = { ...definition, command: runtime.command, args: runtime.args };
    const options = orUndefined(
        call<JsonValue | null>('typescript.applyOptions', {
            options: definition.initializationOptions,
            tsserverPath: runtime.tsserverPath,
        }),
    );
    if (options !== undefined) {
        prepared.initializationOptions = options;
    }
    return prepared;
}

/** True when `version` is at least `minimum`, comparing numeric parts only. */
export function isAtLeast(version: string, minimum: string): boolean {
    return call<boolean>('typescript.isAtLeast', { version, minimum });
}

// ---------------------------------------------------------------------- Rust

export const RUSTUP_RESOLUTION_TIMEOUT_MS = 3_000;
export const RUST_ANALYZER_INSTALL_GUIDANCE = 'Install with: rustup component add rust-analyzer';
export const RUST_ANALYZER_RECOVERY_COMMAND = 'rustup component add rust-analyzer';

export type RustRuntimeOrigin = 'rustup' | 'path' | 'unavailable';

export interface RustRuntime {
    command: string;
    args: string[];
    origin: RustRuntimeOrigin;
    label: string;
    notes: string[];
    recoveryCommand?: string;
}

export type RustRuntimeDeps = Pick<
    LanguageServerRuntimeDeps,
    'runRustupWhich' | 'resolveOnPath' | 'isRustupProxy' | 'readFile' | 'env'
>;

export interface PathResolutionOptions {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    isExecutable?: (candidate: string) => boolean;
}

/** rust-analyzer from `rustup which` in the project root, then PATH. */
export function resolveRustRuntime(
    definition: LanguageServerDefinition,
    rootPath: string,
    deps: RustRuntimeDeps = {},
): RustRuntime {
    return call<RustRuntime>('rust.resolve', { definition, rootPath }, deps);
}

/**
 * The outermost Cargo workspace above the file, falling back to the nearest
 * Cargo manifest when no readable workspace manifest is present.
 */
export function resolveRustServerRoot(
    definition: LanguageServerDefinition,
    workspaceRoot: string,
    relativePath: string,
    deps: Pick<RustRuntimeDeps, 'readFile'> & { exists?: (candidate: string) => boolean } = {},
): string {
    return call<string>('rust.root', { definition, workspaceRoot, relativePath }, deps);
}

export function applyRustRuntime(definition: LanguageServerDefinition, runtime: RustRuntime): LanguageServerDefinition {
    return { ...definition, command: runtime.command, args: runtime.args };
}

/** The first PATH entry holding an executable `command`, never through a shell. */
export function findExecutableOnPath(command: string, options: PathResolutionOptions = {}): string | undefined {
    return orUndefined(call<string | null>('findExecutable', { command }, options));
}

// -------------------------------------------------------------------- Python

export type PythonRuntimeOrigin = 'project' | 'bundled' | 'path' | 'unavailable';

export interface PythonRuntime {
    command: string;
    args: string[];
    origin: PythonRuntimeOrigin;
    label: string;
}

export type PythonRuntimeDeps = Pick<
    LanguageServerRuntimeDeps,
    'exists' | 'isExecutable' | 'realpath' | 'resolveBundled' | 'resolveOnPath' | 'env' | 'nodePath' | 'pathApi' | 'platform'
>;

/** Pyright: the project's, CoC's, then PATH; run through Node, never a shim. */
export function resolvePythonRuntime(
    definition: LanguageServerDefinition,
    rootPath: string,
    deps: PythonRuntimeDeps = {},
): PythonRuntime {
    return call<PythonRuntime>('python.resolve', { definition, rootPath }, deps);
}

/**
 * Applies a resolved runtime and, with a root, the project's virtual
 * environment as `python.pythonPath` unless settings name one.
 */
export function applyPythonRuntime(
    definition: LanguageServerDefinition,
    runtime: PythonRuntime,
    rootPath?: string,
    deps: Pick<PythonRuntimeDeps, 'isExecutable' | 'pathApi' | 'platform'> = {},
): LanguageServerDefinition {
    const prepared: LanguageServerDefinition = { ...definition, command: runtime.command, args: runtime.args };
    const settings = orUndefined(
        call<JsonValue | null>('python.applySettings', { settings: definition.settings, rootPath }, deps),
    );
    if (settings !== undefined) {
        prepared.settings = settings;
    }
    return prepared;
}

/**
 * Python's nearest project marker, checked on canonical paths so a symlink
 * cannot move the project outside its owning workspace.
 */
export function resolvePythonServerRoot(
    definition: LanguageServerDefinition,
    workspaceRoot: string,
    relativePath: string,
    deps: Pick<PythonRuntimeDeps, 'exists' | 'pathApi' | 'realpath'> = {},
): string {
    return call<string>('python.root', { definition, workspaceRoot, relativePath }, deps);
}

/** A usable project-local interpreter: `.venv`, then `venv`. */
export function resolvePythonInterpreter(
    rootPath: string,
    deps: Pick<PythonRuntimeDeps, 'isExecutable' | 'pathApi' | 'platform'> = {},
): string | undefined {
    return orUndefined(call<string | null>('python.interpreter', { rootPath }, deps));
}

// -------------------------------------------------------------------- clangd

export type ClangdRuntimeOrigin = 'path' | 'well-known' | 'unavailable';

export interface ClangdRuntime {
    command: string;
    args: string[];
    origin: ClangdRuntimeOrigin;
    label: string;
    notes?: string[];
    recoveryCommand?: string;
}

export type ClangdRuntimeDeps = Pick<
    LanguageServerRuntimeDeps,
    'exists' | 'isExecutable' | 'readDir' | 'resolveOnPath' | 'platform' | 'env'
>;

/** clangd on PATH, then where LLVM installs it on this platform. */
export function resolveClangdRuntime(definition: LanguageServerDefinition, deps: ClangdRuntimeDeps = {}): ClangdRuntime {
    return call<ClangdRuntime>('clangd.resolve', { definition }, deps);
}

/** The command that installs clangd on `platform`. */
export function clangdInstallCommand(platform: NodeJS.Platform): string {
    return call<string>('clangd.installCommand', { platform });
}

export function applyClangdRuntime(definition: LanguageServerDefinition, runtime: ClangdRuntime): LanguageServerDefinition {
    return { ...definition, command: runtime.command, args: runtime.args };
}

export function resolveClangdServerRoot(
    definition: LanguageServerDefinition,
    workspaceRoot: string,
    relativePath: string,
    deps: Pick<ClangdRuntimeDeps, 'exists'> = {},
): string {
    return resolveServerRoot(definition, workspaceRoot, relativePath, deps.exists);
}

// ------------------------------------------------------------- symbol index

export type SymbolsRuntimeOrigin = 'bundled' | 'unavailable';

export interface SymbolsRuntime {
    command: string;
    args: string[];
    origin: SymbolsRuntimeOrigin;
    label: string;
    notes?: string[];
    recoveryCommand?: string;
}

export type SymbolsRuntimeDeps = Pick<LanguageServerRuntimeDeps, 'dataDir' | 'workspaceId' | 'resolveSymbolsLspBinary'>;

/** File name of the index, shared with the build that produced it. */
export const SYMBOL_INDEX_FILE_NAME = 'symbol-index.sqlite';

/** Safe command a user may run to produce the missing binary. */
export const SYMBOLS_LSP_BUILD_COMMAND = 'npm run build:native -w packages/coc-native';

/** Where a workspace's symbol index lives: `<dataDir>/repos/<id>/symbol-index.sqlite`. */
export function symbolIndexDatabasePath(dataDir: string, workspaceId: string): string {
    return call<string>('symbols.databasePath', { dataDir }, { workspaceId });
}

/**
 * The bundled `coc-symbols-lsp`, told this workspace's index with
 * `--database` ahead of the definition's own arguments.
 */
export function resolveSymbolsRuntime(definition: LanguageServerDefinition, deps: SymbolsRuntimeDeps = {}): SymbolsRuntime {
    return call<SymbolsRuntime>('symbols.resolve', { definition }, deps);
}

export function applySymbolsRuntime(definition: LanguageServerDefinition, runtime: SymbolsRuntime): LanguageServerDefinition {
    return { ...definition, command: runtime.command, args: runtime.args };
}

// ----------------------------------------------------------------- toolchain

export interface ToolchainRuntime {
    command: string;
    args: string[];
    origin: 'path' | 'managed' | 'well-known' | 'unavailable';
    label: string;
    notes: string[];
    recoveryCommand?: string;
}

export type ToolchainRuntimeDeps = Pick<
    LanguageServerRuntimeDeps,
    'resolveOnPath' | 'isExecutable' | 'readFile' | 'platform' | 'env' | 'homeDir' | 'nodePath' | 'dataDir'
>;

/** True when a toolchain preset still points at its own command. */
export function claimsToolchain(definition: LanguageServerDefinition): boolean {
    return call<boolean>('toolchain.claims', { definition });
}

/**
 * A toolchain server on the effective PATH, in CoC's managed install, or in
 * its toolchain's folders; otherwise "not installed" with an install hint.
 */
export function resolveToolchainRuntime(
    definition: LanguageServerDefinition,
    deps: ToolchainRuntimeDeps = {},
): ToolchainRuntime {
    return call<ToolchainRuntime>('toolchain.resolve', { definition }, deps);
}

/** The script an npm shim runs, read from the package's own `bin` field. */
export function npmEntryPoint(
    shim: string,
    npmPackage: string,
    binName: string,
    pathApi: path.PlatformPath,
    readFile: (file: string) => string | undefined,
): string | undefined {
    return orUndefined(
        call<string | null>(
            'toolchain.npmEntryPoint',
            { shim, npmPackage, binName, pathWin32: pathApi === path.win32 },
            { readFile },
        ),
    );
}

export function applyToolchainRuntime(definition: LanguageServerDefinition, runtime: ToolchainRuntime): LanguageServerDefinition {
    return { ...definition, command: runtime.command, args: runtime.args };
}

// ----------------------------------------------------------------- installer

/** Folder under the CoC data dir that holds installed servers. */
export const MANAGED_SERVERS_DIR = 'language-servers';

export type InstallerDeps = Pick<LanguageServerRuntimeDeps, 'platform' | 'env' | 'resolveOnPath' | 'exists' | 'nodePath'>;

export interface InstallCommand {
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
}

/** What installing a definition takes, before anything runs. */
export type LanguageServerInstallPlan =
    | { kind: 'unsupported'; message: string }
    | { kind: 'missing-tool'; message: string }
    | { kind: 'download'; root: string; url: string; sha256: string }
    | { kind: 'run'; root: string; binDir: string; command: InstallCommand };

interface NativeInstallCommand {
    command: string;
    args: string[];
    envAdd: [string, string][];
}

function withEnv(native: NativeInstallCommand, deps: InstallerDeps): InstallCommand {
    const env = deps.env ?? process.env;
    return {
        command: native.command,
        args: native.args,
        env: native.envAdd.length > 0 ? { ...env, ...Object.fromEntries(native.envAdd) } : env,
    };
}

/** The folder a definition's managed install lives in. */
export function managedServerRoot(dataDir: string, definitionId: string): string {
    return call<string>('installer.managedRoot', { dataDir, definitionId });
}

/** Folders that hold a managed install's executables; empty when CoC cannot install it. */
export function managedServerDirs(dataDir: string, definitionId: string): string[] {
    return call<string[]>('installer.managedDirs', { dataDir, definitionId });
}

/** npm package installed for a definition, when it is npm-distributed. */
export function managedNpmPackage(definitionId: string): string | undefined {
    return orUndefined(call<string | null>('installer.npmPackage', { definitionId }));
}

/** Ids CoC can install on this host right now. */
export function installableDefinitionIds(deps: InstallerDeps = {}): string[] {
    return call<string[]>('installer.installable', {}, deps);
}

/**
 * The process that installs `definitionId` into `root`, or undefined when
 * there is no installer or its package manager is missing.
 */
export function buildInstallCommand(definitionId: string, root: string, deps: InstallerDeps = {}): InstallCommand | undefined {
    const native = orUndefined(call<NativeInstallCommand | null>('installer.buildCommand', { definitionId, root }, deps));
    return native && withEnv(native, deps);
}

/** What `installLanguageServer` runs, or why it cannot. */
export function planLanguageServerInstall(
    dataDir: string,
    definitionId: string,
    deps: InstallerDeps = {},
): LanguageServerInstallPlan {
    const plan = call<
        | { kind: 'unsupported' | 'missing-tool'; message: string }
        | { kind: 'download'; root: string; url: string; sha256: string }
        | { kind: 'run'; root: string; binDir: string; command: NativeInstallCommand }
    >('installer.plan', { dataDir, definitionId }, deps);
    return plan.kind === 'run' ? { ...plan, command: withEnv(plan.command, deps) } : plan;
}

/** A failed install's message: the exit (or a timeout), then its last five output lines. */
export function languageServerInstallFailureMessage(code: number | null, output: string): string {
    return call<string>('installer.failureMessage', { code, output });
}

// ---------------------------------------------------- workspace configuration

/** Workspace language-server configuration, as `language-servers.json` holds it. */
export interface LanguageServerConfigShape {
    definitions: LanguageServerDefinition[];
    searchPaths?: string[];
    disabled?: string[];
}

export interface LanguageServerConfigIssue {
    filePath: string;
    kind: 'invalid-json' | 'invalid-shape' | 'invalid-definition' | 'invalid-search-path' | 'invalid-disabled';
    message: string;
}

/**
 * What a parsed `language-servers.json` yields: invalid definitions, search
 * paths and disabled ids are dropped with a warning each, and a value that is
 * not an object yields the empty configuration and an `invalid-shape`
 * warning. `filePath` only labels the warnings.
 */
export function normalizeLanguageServerConfig(
    parsed: unknown,
    filePath: string,
): { value: LanguageServerConfigShape; status: 'ok' | 'invalid'; warnings: LanguageServerConfigIssue[] } {
    return call('config.normalize', { parsedText: JSON.stringify(parsed) ?? 'null', filePath, win32: process.platform === 'win32' });
}

/**
 * The configuration a write keeps, or every field error addressed from the
 * configuration's root (`definitions.0.command`, `searchPaths.1`, `disabled`).
 */
export function validateLanguageServerConfigForWrite(
    config: Partial<LanguageServerConfigShape>,
): { ok: true; config: LanguageServerConfigShape } | { ok: false; errors: { field: string; message: string }[] } {
    return call('config.validateWrite', {
        definitions: config.definitions ?? [],
        searchPaths: config.searchPaths ?? [],
        disabled: config.disabled ?? [],
        win32: process.platform === 'win32',
    });
}

/**
 * Validates a list of definition ids to turn off. Ids that name no
 * definition are kept: a custom definition may be added back later, and an
 * unknown id disables nothing.
 */
export function validateDisabledIds(raw: unknown): { disabled: string[]; errors: { field: string; message: string }[] } {
    return call('config.validateDisabled', { rawText: JSON.stringify(raw) ?? 'null' });
}

// ---------------------------------------------------------- external sources

/** Why an external definition source could not be read. */
export type ExternalSourceFailure =
    | 'unknown-resource'
    | 'expired'
    | 'moved'
    | 'not-a-file'
    | 'too-large'
    | 'binary'
    | 'read-failed'
    | 'cancelled';

/** Why an external read failed, in words the editor can show. */
export function describeExternalSourceFailure(reason: ExternalSourceFailure): string {
    return call<string>('external.describeFailure', { reason });
}

/**
 * The semantic-tokens request a session can answer for a whole external file:
 * `full` when advertised, otherwise `range` spanning every line. Read from the
 * `initialize` capabilities, then from a later dynamic registration.
 * Undefined when the server offers neither, so no request is made at all.
 */
export function externalSemanticTokensRequest(
    state: { capabilities?: Record<string, unknown>; dynamicRegistrations?: { method: string; registerOptions?: unknown }[] },
    content: string,
): { method: string; params: Record<string, unknown> } | undefined {
    return orUndefined(
        call<{ method: string; params: Record<string, unknown> } | null>('external.semanticTokensRequest', {
            capabilities: state.capabilities,
            dynamicRegistrations: state.dynamicRegistrations,
            content,
        }),
    );
}
