/**
 * Per-definition root and runtime preparation.
 *
 * A definition describes what to start; an adapter fills in what only that
 * language knows — how to select its project root and which runtime exists on
 * this host. Those decisions run natively in coc-native
 * (`language-server-runtimes.ts`); this layer adds what only the host process
 * has: CoC's own packaged servers, the effective environment and the document
 * the TypeScript session opens to load a project.
 *
 * An adapter runs only for a built-in preset that still points at its own
 * command. Repointing a preset at another executable in workspace settings is
 * an explicit choice, and preparation must not undo it.
 */

import {
    prepareLanguageServerRuntime,
    resolveLanguageServerDefinitionRoot,
    type LanguageServerDefinition,
    type LanguageServerRuntimeDeps,
} from '@plusplusoneplusplus/coc-native';
import { createRequire } from 'module';
import { resolvePrimeDocument } from './prime-document';
import type { LanguageServerPrimeDocument } from './types';

export interface PreparedDefinition {
    /** The definition to start, with any resolved executable applied. */
    definition: LanguageServerDefinition;
    /** Short summary of the resolved runtime. Safe to show a user. */
    runtimeLabel?: string;
    /** Name to use for the executable in user-facing text, never a host path. */
    commandLabel?: string;
    /** User-facing notes, e.g. why a workspace toolchain was rejected. */
    notes?: string[];
    /** Safe command the user may copy and run themselves. */
    recoveryCommand?: string;
    /**
     * Environment for the server process when the workspace adds search
     * paths. Undefined means inherit. Never sent to a browser.
     */
    env?: NodeJS.ProcessEnv;
    /**
     * Resolves a document the session opens itself so the server has a project
     * loaded. Only languages whose servers need one supply it.
     */
    primeDocument?: () => LanguageServerPrimeDocument | undefined;
}

export type PrepareDefinitionDeps = LanguageServerRuntimeDeps;

// `__filename` rather than `import.meta.url`: this package compiles to CommonJS.
const bundledRequire = createRequire(__filename);

/** The servers CoC packages (`typescript-language-server`, Pyright) resolve from CoC itself. */
function resolveBundled(specifier: string): string | undefined {
    try {
        return bundledRequire.resolve(specifier);
    } catch {
        return undefined;
    }
}

function withHostDefaults(deps: PrepareDefinitionDeps): PrepareDefinitionDeps {
    return deps.resolveBundled ? deps : { ...deps, resolveBundled };
}

export function resolveDefinitionRoot(
    definition: LanguageServerDefinition,
    workspaceRoot: string,
    relativePath: string,
    deps: PrepareDefinitionDeps = {},
): string {
    return resolveLanguageServerDefinitionRoot(definition, workspaceRoot, relativePath, withHostDefaults(deps));
}

/**
 * Resolves the runtime for one definition and project root. Returns the
 * definition unchanged when no adapter claims it. `deps.env` is the effective
 * environment: adapters discover executables with it and the session spawns
 * with it.
 */
export function prepareDefinitionForRoot(
    definition: LanguageServerDefinition,
    rootPath: string,
    deps: PrepareDefinitionDeps = {},
): PreparedDefinition {
    const prepared = prepareRuntime(definition, rootPath, withHostDefaults(deps));
    return deps.env ? { ...prepared, env: deps.env } : prepared;
}

function prepareRuntime(
    definition: LanguageServerDefinition,
    rootPath: string,
    deps: PrepareDefinitionDeps,
): PreparedDefinition {
    const runtime = prepareLanguageServerRuntime(definition, rootPath, deps);
    if (!runtime) {
        return { definition };
    }
    const prepared: LanguageServerDefinition = { ...definition, command: runtime.command, args: runtime.args };
    if (runtime.initializationOptions !== undefined) {
        prepared.initializationOptions = runtime.initializationOptions;
    }
    if (runtime.settings !== undefined) {
        prepared.settings = runtime.settings;
    }
    const { runtimeLabel, commandLabel, notes, recoveryCommand } = runtime;
    switch (runtime.adapter) {
        case 'typescript':
            return {
                definition: prepared,
                runtimeLabel,
                commandLabel,
                notes,
                // `tsserver` answers `workspace/symbol` only from the project of
                // the first open file, so Go To All finds nothing until one is
                // open. The session opens this one when nothing else is.
                primeDocument: () => resolvePrimeDocument(definition, rootPath),
            };
        case 'python':
            return { definition: prepared, runtimeLabel, commandLabel };
        default:
            return { definition: prepared, runtimeLabel, commandLabel, notes, recoveryCommand };
    }
}
