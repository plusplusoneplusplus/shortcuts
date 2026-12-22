/**
 * Per-definition root and runtime preparation.
 *
 * A definition describes what to start; an adapter fills in what only that
 * language knows — how to select its project root and which runtime exists on
 * this host. The manager calls this registry and stays language-neutral: no
 * shared session, transport, or editor code branches on a language.
 *
 * An adapter runs only for a built-in preset that still points at its own
 * command. Repointing a preset at another executable in workspace settings is
 * an explicit choice, and preparation must not undo it.
 */

import {
    languageServerPreset,
    resolveServerRoot,
    type LanguageServerDefinition,
} from '@plusplusoneplusplus/coc-native';
import { applyClangdRuntime, resolveClangdRuntime, resolveClangdServerRoot } from './clangd-adapter';
import type { ClangdRuntimeDeps } from './clangd-adapter';
import { resolvePrimeDocument } from './prime-document';
import { applyPythonRuntime, resolvePythonRuntime, resolvePythonServerRoot } from './python-adapter';
import type { PythonRuntimeDeps } from './python-adapter';
import { applyRustRuntime, resolveRustRuntime, resolveRustServerRoot } from './rust-adapter';
import type { RustRuntimeDeps } from './rust-adapter';
import { applySymbolsRuntime, resolveSymbolsRuntime } from './symbols-adapter';
import type { SymbolsRuntimeDeps } from './symbols-adapter';
import { applyToolchainRuntime, claimsToolchain, resolveToolchainRuntime } from './toolchain-adapter';
import type { ToolchainRuntimeDeps } from './toolchain-adapter';
import { applyTypeScriptRuntime, resolveTypeScriptRuntime } from './typescript-adapter';
import type { TypeScriptRuntimeDeps } from './typescript-adapter';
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

export type PrepareDefinitionDeps =
    & TypeScriptRuntimeDeps
    & RustRuntimeDeps
    & PythonRuntimeDeps
    & ClangdRuntimeDeps
    & SymbolsRuntimeDeps
    & ToolchainRuntimeDeps;

export function resolveDefinitionRoot(
    definition: LanguageServerDefinition,
    workspaceRoot: string,
    relativePath: string,
    deps: PrepareDefinitionDeps = {},
): string {
    if (definition.id === 'rust' && definition.builtIn === true) {
        return resolveRustServerRoot(definition, workspaceRoot, relativePath, deps);
    }
    if (claimsPython(definition)) {
        return resolvePythonServerRoot(definition, workspaceRoot, relativePath, deps);
    }
    if (claimsClangd(definition)) {
        return resolveClangdServerRoot(definition, workspaceRoot, relativePath, deps);
    }
    return resolveServerRoot(definition, workspaceRoot, relativePath, deps.exists);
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
    const prepared = prepareRuntime(definition, rootPath, deps);
    return deps.env ? { ...prepared, env: deps.env } : prepared;
}

function prepareRuntime(
    definition: LanguageServerDefinition,
    rootPath: string,
    deps: PrepareDefinitionDeps,
): PreparedDefinition {
    if (claimsTypeScript(definition)) {
        const runtime = resolveTypeScriptRuntime(definition, rootPath, deps);
        return {
            definition: applyTypeScriptRuntime(definition, runtime),
            runtimeLabel: runtime.label,
            commandLabel: languageServerPreset('typescript').command,
            notes: runtime.notes,
            // `tsserver` answers `workspace/symbol` only from the project of
            // the first open file, so Go To All finds nothing until one is
            // open. The session opens this one when nothing else is.
            primeDocument: () => resolvePrimeDocument(definition, rootPath),
        };
    }
    if (claimsRust(definition)) {
        const runtime = resolveRustRuntime(definition, rootPath, deps);
        return {
            definition: applyRustRuntime(definition, runtime),
            runtimeLabel: runtime.label,
            commandLabel: languageServerPreset('rust').command,
            notes: runtime.notes,
            recoveryCommand: runtime.recoveryCommand,
        };
    }
    if (claimsPython(definition)) {
        const runtime = resolvePythonRuntime(definition, rootPath, deps);
        return {
            definition: applyPythonRuntime(definition, runtime, rootPath, deps),
            runtimeLabel: runtime.label,
            commandLabel: languageServerPreset('python').command,
        };
    }
    if (claimsSymbols(definition)) {
        const runtime = resolveSymbolsRuntime(definition, deps);
        return {
            definition: applySymbolsRuntime(definition, runtime),
            runtimeLabel: runtime.label,
            commandLabel: languageServerPreset('coc-symbols').command,
            notes: runtime.notes,
            recoveryCommand: runtime.recoveryCommand,
        };
    }
    if (claimsClangd(definition)) {
        const runtime = resolveClangdRuntime(definition, deps);
        return {
            definition: applyClangdRuntime(definition, runtime),
            runtimeLabel: runtime.label,
            commandLabel: languageServerPreset('clangd').command,
            notes: runtime.notes,
            recoveryCommand: runtime.recoveryCommand,
        };
    }
    if (claimsToolchain(definition)) {
        const runtime = resolveToolchainRuntime(definition, deps);
        return {
            definition: applyToolchainRuntime(definition, runtime),
            runtimeLabel: runtime.label,
            commandLabel: definition.command,
            notes: runtime.notes,
            recoveryCommand: runtime.recoveryCommand,
        };
    }
    return { definition };
}

function claimsTypeScript(definition: LanguageServerDefinition): boolean {
    return (
        definition.id === 'typescript' &&
        definition.builtIn === true &&
        definition.command === languageServerPreset('typescript').command
    );
}

function claimsRust(definition: LanguageServerDefinition): boolean {
    return definition.id === 'rust' && definition.builtIn === true && definition.command === languageServerPreset('rust').command;
}

function claimsPython(definition: LanguageServerDefinition): boolean {
    return (
        definition.id === 'python' &&
        definition.builtIn === true &&
        definition.command === languageServerPreset('python').command
    );
}

function claimsSymbols(definition: LanguageServerDefinition): boolean {
    return (
        definition.id === 'coc-symbols' &&
        definition.builtIn === true &&
        definition.command === languageServerPreset('coc-symbols').command
    );
}

function claimsClangd(definition: LanguageServerDefinition): boolean {
    return (
        definition.id === 'clangd' &&
        definition.builtIn === true &&
        definition.command === languageServerPreset('clangd').command
    );
}
