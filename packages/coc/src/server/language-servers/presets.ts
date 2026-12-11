import type { LanguageServerDefinition } from './types';

/**
 * Built-in languages are ordinary definitions: the runtime treats them like
 * user-supplied ones, so language-specific behavior stays in adapters.
 *
 * They are available in every workspace and start only on demand.
 */
export const TYPESCRIPT_PRESET: LanguageServerDefinition = {
    id: 'typescript',
    displayName: 'TypeScript',
    languageIds: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'],
    filePatterns: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    command: 'typescript-language-server',
    args: ['--stdio'],
    rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json'],
    extensionLanguageIds: {
        '.ts': 'typescript',
        '.mts': 'typescript',
        '.cts': 'typescript',
        '.tsx': 'typescriptreact',
        '.js': 'javascript',
        '.mjs': 'javascript',
        '.cjs': 'javascript',
        '.jsx': 'javascriptreact',
    },
    priority: 100,
    builtIn: true,
};

export const RUST_PRESET: LanguageServerDefinition = {
    id: 'rust',
    displayName: 'Rust',
    languageIds: ['rust'],
    filePatterns: ['**/*.rs'],
    command: 'rust-analyzer',
    args: [],
    rootMarkers: ['Cargo.toml'],
    extensionLanguageIds: {
        '.rs': 'rust',
    },
    initializationOptions: {
        checkOnSave: false,
        cargo: {
            buildScripts: {
                enable: true,
            },
        },
        procMacro: {
            enable: true,
        },
    },
    priority: 100,
    builtIn: true,
};

export const PYTHON_PRESET: LanguageServerDefinition = {
    id: 'python',
    displayName: 'Python',
    languageIds: ['python'],
    filePatterns: ['**/*.{py,pyi,pyw}'],
    command: 'pyright-langserver',
    args: ['--stdio'],
    rootMarkers: ['pyrightconfig.json', 'pyproject.toml', 'setup.cfg', 'setup.py', 'requirements.txt'],
    extensionLanguageIds: {
        '.py': 'python',
        '.pyi': 'python',
        '.pyw': 'python',
    },
    settings: {
        python: {
            analysis: {
                typeCheckingMode: 'basic',
                diagnosticMode: 'openFilesOnly',
            },
        },
    },
    priority: 100,
    builtIn: true,
};

export const CLANGD_PRESET: LanguageServerDefinition = {
    id: 'clangd',
    displayName: 'C / C++ (clangd)',
    languageIds: ['c', 'cpp', 'objective-c', 'objective-cpp', 'cuda'],
    filePatterns: ['**/*.{c,cc,cpp,cxx,c++,h,hh,hpp,hxx,h++,inl,ipp,cu,cuh,m,mm}'],
    command: 'clangd',
    args: ['--background-index=false'],
    rootMarkers: ['compile_commands.json', '.clangd', 'compile_flags.txt'],
    extensionLanguageIds: {
        '.c': 'c',
        '.cc': 'cpp',
        '.cpp': 'cpp',
        '.cxx': 'cpp',
        '.c++': 'cpp',
        '.h': 'cpp',
        '.hh': 'cpp',
        '.hpp': 'cpp',
        '.hxx': 'cpp',
        '.h++': 'cpp',
        '.inl': 'cpp',
        '.ipp': 'cpp',
        '.cu': 'cuda',
        '.cuh': 'cuda',
        '.m': 'objective-c',
        '.mm': 'objective-cpp',
    },
    priority: 100,
    sessionScope: 'workspace',
    maxSessions: 4,
    requestTimeoutMs: 120_000,
    idleTimeoutMs: 30 * 60_000,
    builtIn: true,
};

/**
 * CoC's own C-family symbol index, served over the same transport as clangd.
 *
 * It claims exactly the files clangd claims, at a lower priority: clangd is
 * the precise answer when it has a compilation database, and this is the fuzzy
 * one that still answers across translation units when clangd returns nothing.
 * Both attach to the same document and the client merges them, so the priority
 * only orders the merge — it does not pick a winner.
 */
export const COC_SYMBOLS_PRESET: LanguageServerDefinition = {
    id: 'coc-symbols',
    displayName: 'C / C++ (symbol index)',
    languageIds: CLANGD_PRESET.languageIds,
    filePatterns: CLANGD_PRESET.filePatterns,
    command: 'coc-symbols-lsp',
    args: [],
    // The index is one database per workspace, so the workspace root is the
    // only root that makes sense — a nested marker would shard it.
    rootMarkers: [],
    extensionLanguageIds: CLANGD_PRESET.extensionLanguageIds,
    priority: 50,
    sessionScope: 'workspace',
    // One process per workspace, plus room for the per-editing-session fallback
    // the manager falls back to when two browsers open the same document. More
    // than that would mean several watchers walking the same tree.
    maxSessions: 2,
    requestTimeoutMs: 30_000,
    idleTimeoutMs: 30 * 60_000,
    builtIn: true,
};

/**
 * Servers CoC does not bundle. Each one is found on the host (see
 * `toolchain-adapter.ts`), starts on demand like every other preset, and
 * reports itself as not installed — with an install command where one is
 * known — when the host has no copy.
 *
 * JSON, CSS and HTML are deliberately absent: Monaco ships its own language
 * workers for them, and a second provider would double every hover and
 * diagnostic.
 */
export const GO_PRESET: LanguageServerDefinition = {
    id: 'go',
    displayName: 'Go',
    languageIds: ['go'],
    filePatterns: ['**/*.go'],
    command: 'gopls',
    args: [],
    rootMarkers: ['go.work', 'go.mod'],
    extensionLanguageIds: { '.go': 'go' },
    priority: 100,
    maxSessions: 2,
    builtIn: true,
};

export const CSHARP_PRESET: LanguageServerDefinition = {
    id: 'csharp',
    displayName: 'C#',
    languageIds: ['csharp'],
    filePatterns: ['**/*.{cs,csx}'],
    command: 'csharp-ls',
    args: [],
    // csharp-ls finds the solution itself, so it always starts at the
    // workspace root rather than at the nearest project file.
    rootMarkers: [],
    extensionLanguageIds: { '.cs': 'csharp', '.csx': 'csharp' },
    priority: 100,
    sessionScope: 'workspace',
    maxSessions: 1,
    requestTimeoutMs: 120_000,
    idleTimeoutMs: 30 * 60_000,
    builtIn: true,
};

export const JAVA_PRESET: LanguageServerDefinition = {
    id: 'java',
    displayName: 'Java',
    languageIds: ['java'],
    filePatterns: ['**/*.java'],
    command: 'jdtls',
    args: [],
    // One JVM per workspace: a multi-module build has a pom or Gradle file in
    // every module, and a process per module would not fit any memory budget.
    rootMarkers: [],
    extensionLanguageIds: { '.java': 'java' },
    priority: 100,
    sessionScope: 'workspace',
    maxSessions: 1,
    requestTimeoutMs: 120_000,
    idleTimeoutMs: 30 * 60_000,
    builtIn: true,
};

export const KOTLIN_PRESET: LanguageServerDefinition = {
    id: 'kotlin',
    displayName: 'Kotlin',
    languageIds: ['kotlin'],
    filePatterns: ['**/*.{kt,kts}'],
    command: 'kotlin-language-server',
    args: [],
    rootMarkers: [],
    extensionLanguageIds: { '.kt': 'kotlin', '.kts': 'kotlin' },
    priority: 100,
    sessionScope: 'workspace',
    maxSessions: 1,
    requestTimeoutMs: 120_000,
    idleTimeoutMs: 30 * 60_000,
    builtIn: true,
};

export const SWIFT_PRESET: LanguageServerDefinition = {
    id: 'swift',
    displayName: 'Swift',
    languageIds: ['swift'],
    filePatterns: ['**/*.swift'],
    command: 'sourcekit-lsp',
    args: [],
    rootMarkers: ['Package.swift'],
    extensionLanguageIds: { '.swift': 'swift' },
    priority: 100,
    maxSessions: 2,
    builtIn: true,
};

export const RUBY_PRESET: LanguageServerDefinition = {
    id: 'ruby',
    displayName: 'Ruby',
    languageIds: ['ruby'],
    filePatterns: ['**/*.{rb,rake,gemspec}'],
    command: 'ruby-lsp',
    args: [],
    rootMarkers: ['Gemfile'],
    extensionLanguageIds: { '.rb': 'ruby', '.rake': 'ruby', '.gemspec': 'ruby' },
    priority: 100,
    maxSessions: 2,
    builtIn: true,
};

export const PHP_PRESET: LanguageServerDefinition = {
    id: 'php',
    displayName: 'PHP',
    languageIds: ['php'],
    filePatterns: ['**/*.php'],
    command: 'intelephense',
    args: ['--stdio'],
    rootMarkers: ['composer.json'],
    extensionLanguageIds: { '.php': 'php' },
    priority: 100,
    maxSessions: 2,
    builtIn: true,
};

export const SHELL_PRESET: LanguageServerDefinition = {
    id: 'shell',
    displayName: 'Shell',
    languageIds: ['shellscript'],
    filePatterns: ['**/*.{sh,bash}'],
    command: 'bash-language-server',
    args: ['start'],
    rootMarkers: [],
    extensionLanguageIds: { '.sh': 'shellscript', '.bash': 'shellscript' },
    priority: 100,
    sessionScope: 'workspace',
    maxSessions: 1,
    builtIn: true,
};

export const YAML_PRESET: LanguageServerDefinition = {
    id: 'yaml',
    displayName: 'YAML',
    languageIds: ['yaml'],
    filePatterns: ['**/*.{yaml,yml}'],
    command: 'yaml-language-server',
    args: ['--stdio'],
    rootMarkers: [],
    extensionLanguageIds: { '.yaml': 'yaml', '.yml': 'yaml' },
    priority: 100,
    sessionScope: 'workspace',
    maxSessions: 1,
    // Nearly every repository has YAML, and the server has no symbols worth
    // searching, so Go To All never starts it.
    workspaceSymbols: false,
    builtIn: true,
};

export const LUA_PRESET: LanguageServerDefinition = {
    id: 'lua',
    displayName: 'Lua',
    languageIds: ['lua'],
    filePatterns: ['**/*.lua'],
    command: 'lua-language-server',
    args: [],
    rootMarkers: ['.luarc.json', '.luarc.jsonc'],
    extensionLanguageIds: { '.lua': 'lua' },
    priority: 100,
    maxSessions: 2,
    builtIn: true,
};

export const TERRAFORM_PRESET: LanguageServerDefinition = {
    id: 'terraform',
    displayName: 'Terraform',
    languageIds: ['terraform', 'terraform-vars'],
    filePatterns: ['**/*.{tf,tfvars}'],
    command: 'terraform-ls',
    args: ['serve'],
    rootMarkers: [],
    extensionLanguageIds: { '.tf': 'terraform', '.tfvars': 'terraform-vars' },
    priority: 100,
    sessionScope: 'workspace',
    maxSessions: 1,
    builtIn: true,
};

export const ZIG_PRESET: LanguageServerDefinition = {
    id: 'zig',
    displayName: 'Zig',
    languageIds: ['zig'],
    filePatterns: ['**/*.zig'],
    command: 'zls',
    args: [],
    rootMarkers: ['build.zig'],
    extensionLanguageIds: { '.zig': 'zig' },
    priority: 100,
    maxSessions: 2,
    builtIn: true,
};

/** Presets whose server is found on the host rather than bundled. */
export const TOOLCHAIN_PRESETS: readonly LanguageServerDefinition[] = [
    GO_PRESET,
    CSHARP_PRESET,
    JAVA_PRESET,
    KOTLIN_PRESET,
    SWIFT_PRESET,
    RUBY_PRESET,
    PHP_PRESET,
    SHELL_PRESET,
    YAML_PRESET,
    LUA_PRESET,
    TERRAFORM_PRESET,
    ZIG_PRESET,
];

/** Definitions shipped with CoC. Callers must not mutate the returned objects. */
export function builtInLanguageServerDefinitions(): LanguageServerDefinition[] {
    return [TYPESCRIPT_PRESET, RUST_PRESET, PYTHON_PRESET, CLANGD_PRESET, COC_SYMBOLS_PRESET, ...TOOLCHAIN_PRESETS];
}

/**
 * Merge built-in presets with workspace-configured definitions. A workspace
 * definition sharing a preset's id overrides its runtime and project configuration.
 */
export function mergeWithBuiltIns(configured: LanguageServerDefinition[]): LanguageServerDefinition[] {
    const byId = new Map<string, LanguageServerDefinition>();
    for (const definition of builtInLanguageServerDefinitions()) {
        byId.set(definition.id, definition);
    }
    for (const definition of configured) {
        const preset = byId.get(definition.id);
        byId.set(definition.id, preset ? { ...preset, ...definition, builtIn: true } : definition);
    }
    return [...byId.values()];
}
