/**
 * Discovery for presets CoC does not bundle (see `toolchainLanguageServerPresets()`).
 *
 * Each server is looked up on the effective PATH (which already carries the
 * workspace search paths), then in CoC's own managed install (see
 * `installer.ts`), then in the folders its toolchain installs into
 * but a desktop app's short PATH often lacks. When nothing is found the
 * configured command is kept, so the session's existing start-failure path
 * reports "not found", and the install command travels with it.
 *
 * An npm-distributed server found as a Windows `.cmd` shim is run through
 * Node with the package's own entry point, because the session never spawns
 * through a shell.
 */

import { toolchainLanguageServerPresets, type LanguageServerDefinition } from '@plusplusoneplusplus/coc-native';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { managedServerDirs } from './installer';
import { findExecutableOnPath } from './rust-adapter';

export interface ToolchainRuntimeDeps {
    resolveOnPath?: (command: string) => string | undefined;
    isExecutable?: (candidate: string) => boolean;
    readFile?: (file: string) => string | undefined;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    /** Node executable used to run an npm package's entry point. */
    nodePath?: string;
    /** CoC data dir, whose managed installs (see `installer.ts`) are searched. */
    dataDir?: string;
}

export interface ToolchainRuntime {
    command: string;
    args: string[];
    origin: 'path' | 'managed' | 'well-known' | 'unavailable';
    label: string;
    notes: string[];
    recoveryCommand?: string;
}

interface HostContext {
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    home: string;
    pathApi: path.PlatformPath;
}

interface ToolchainSpec {
    /** Folders the toolchain installs into, searched after PATH. */
    dirs?: (host: HostContext) => Array<string | undefined>;
    /** Command the user can copy to install the server on this platform. */
    install?: (platform: NodeJS.Platform) => string | undefined;
    /** Where to learn more when no single command installs it. */
    homepage?: string;
    /** npm package name, for running a Windows `.cmd` shim through Node. */
    npmPackage?: string;
}

const HOMEBREW_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

/** Package-manager folders a GUI-launched process often lacks on PATH. */
function systemDirs(host: HostContext): string[] {
    return host.platform === 'darwin' ? HOMEBREW_DIRS : [];
}

function npmGlobalDirs(host: HostContext): Array<string | undefined> {
    if (host.platform === 'win32') {
        return [host.env.APPDATA ? host.pathApi.join(host.env.APPDATA, 'npm') : undefined];
    }
    return [host.pathApi.join(host.home, '.npm-global', 'bin')];
}

function brewOnMac(formula: string): (platform: NodeJS.Platform) => string | undefined {
    return (platform) => (platform === 'darwin' ? `brew install ${formula}` : undefined);
}

function npmSpec(npmPackage: string): ToolchainSpec {
    return {
        dirs: npmGlobalDirs,
        install: () => `npm install -g ${npmPackage}`,
        npmPackage,
    };
}

const TOOLCHAINS: Record<string, ToolchainSpec> = {
    ['go']: {
        dirs: ({ env, home, pathApi }) => [
            env.GOBIN,
            env.GOPATH ? pathApi.join(env.GOPATH.split(pathApi.delimiter)[0], 'bin') : undefined,
            pathApi.join(home, 'go', 'bin'),
        ],
        install: () => 'go install golang.org/x/tools/gopls@latest',
    },
    ['csharp']: {
        dirs: ({ home, pathApi }) => [pathApi.join(home, '.dotnet', 'tools')],
        install: () => 'dotnet tool install --global csharp-ls',
    },
    ['java']: {
        install: brewOnMac('jdtls'),
        homepage: 'https://github.com/eclipse-jdtls/eclipse.jdt.ls',
    },
    ['kotlin']: {
        install: brewOnMac('kotlin-language-server'),
        homepage: 'https://github.com/fwcd/kotlin-language-server',
    },
    ['swift']: {
        install: (platform) => (platform === 'darwin' ? 'xcode-select --install' : undefined),
        homepage: 'https://www.swift.org/install/',
    },
    ['ruby']: {
        dirs: ({ home, pathApi }) => [pathApi.join(home, '.rbenv', 'shims')],
        install: () => 'gem install ruby-lsp',
    },
    ['php']: npmSpec('intelephense'),
    ['shell']: npmSpec('bash-language-server'),
    ['yaml']: npmSpec('yaml-language-server'),
    ['lua']: {
        install: brewOnMac('lua-language-server'),
        homepage: 'https://luals.github.io/#install',
    },
    ['terraform']: {
        install: brewOnMac('hashicorp/tap/terraform-ls'),
        homepage: 'https://github.com/hashicorp/terraform-ls',
    },
    ['zig']: {
        install: brewOnMac('zls'),
        homepage: 'https://github.com/zigtools/zls',
    },
};

/** True when this module discovers the definition's server. */
export function claimsToolchain(definition: LanguageServerDefinition): boolean {
    const spec = TOOLCHAINS[definition.id];
    if (!spec || definition.builtIn !== true) {
        return false;
    }
    // Repointing a preset at another executable is an explicit choice that
    // discovery must not undo.
    return toolchainLanguageServerPresets().some((preset) => preset.id === definition.id && preset.command === definition.command);
}

export function resolveToolchainRuntime(
    definition: LanguageServerDefinition,
    deps: ToolchainRuntimeDeps = {},
): ToolchainRuntime {
    const spec = TOOLCHAINS[definition.id] ?? {};
    const platform = deps.platform ?? process.platform;
    const env = deps.env ?? process.env;
    const host: HostContext = {
        platform,
        env,
        home: deps.homeDir ?? os.homedir(),
        pathApi: platform === 'win32' ? path.win32 : path.posix,
    };
    const isExecutable = deps.isExecutable ?? defaultIsExecutable;

    const onPath = (deps.resolveOnPath ?? ((command) => findExecutableOnPath(command, { env, platform, isExecutable })))(
        definition.command,
    );
    if (onPath) {
        return finish(definition, spec, onPath, 'path', 'Server: system PATH', host, deps);
    }

    const managed = deps.dataDir ? managedServerDirs(deps.dataDir, definition.id) : [];
    if (managed.length > 0) {
        const found = findExecutableOnPath(definition.command, {
            env: { PATH: managed.join(host.pathApi.delimiter), PATHEXT: env.PATHEXT },
            platform,
            isExecutable,
        });
        if (found) {
            return finish(definition, spec, found, 'managed', 'Server: installed by CoC', host, deps);
        }
    }

    const dirs = [...(spec.dirs?.(host) ?? []), ...systemDirs(host)].filter(
        (dir): dir is string => typeof dir === 'string' && dir.length > 0,
    );
    if (dirs.length > 0) {
        const found = findExecutableOnPath(definition.command, {
            env: { PATH: dirs.join(host.pathApi.delimiter), PATHEXT: env.PATHEXT },
            platform,
            isExecutable,
        });
        if (found) {
            return finish(definition, spec, found, 'well-known', 'Server: toolchain folder', host, deps);
        }
    }

    const recoveryCommand = spec.install?.(platform);
    const notes = [
        `${definition.displayName} language server is not installed`,
        recoveryCommand
            ? `Install with: ${recoveryCommand}`
            : spec.homepage
              ? `Install instructions: ${spec.homepage}`
              : undefined,
    ].filter((note): note is string => !!note);
    return {
        command: definition.command,
        args: definition.args,
        origin: 'unavailable',
        label: 'Server: not installed',
        notes,
        ...(recoveryCommand ? { recoveryCommand } : {}),
    };
}

function finish(
    definition: LanguageServerDefinition,
    spec: ToolchainSpec,
    executable: string,
    origin: ToolchainRuntime['origin'],
    label: string,
    host: HostContext,
    deps: ToolchainRuntimeDeps,
): ToolchainRuntime {
    if (host.platform === 'win32' && spec.npmPackage && /\.(cmd|bat)$/i.test(executable)) {
        const entry = npmEntryPoint(executable, spec.npmPackage, definition.command, host.pathApi, deps.readFile ?? defaultReadFile);
        if (entry) {
            return {
                command: deps.nodePath ?? process.execPath,
                args: [entry, ...definition.args],
                origin,
                label,
                notes: [],
            };
        }
    }
    return { command: executable, args: definition.args, origin, label, notes: [] };
}

/**
 * The script an npm shim runs: `<shim dir>/node_modules/<pkg>/<bin>`, read
 * from the package's own `bin` field.
 */
export function npmEntryPoint(
    shim: string,
    npmPackage: string,
    binName: string,
    pathApi: path.PlatformPath,
    readFile: (file: string) => string | undefined,
): string | undefined {
    // A global install puts the shim beside `node_modules`; a `--prefix`
    // install puts it in `node_modules/.bin`.
    const shimDir = pathApi.dirname(shim);
    const modules = pathApi.basename(shimDir) === '.bin' ? pathApi.dirname(shimDir) : pathApi.join(shimDir, 'node_modules');
    const packageDir = pathApi.join(modules, ...npmPackage.split('/'));
    const manifest = readFile(pathApi.join(packageDir, 'package.json'));
    if (!manifest) {
        return undefined;
    }
    try {
        const bin = (JSON.parse(manifest) as { bin?: unknown }).bin;
        const relative = typeof bin === 'string'
            ? bin
            : bin && typeof bin === 'object'
              ? (bin as Record<string, unknown>)[binName]
              : undefined;
        return typeof relative === 'string' && relative ? pathApi.join(packageDir, relative) : undefined;
    } catch {
        return undefined;
    }
}

export function applyToolchainRuntime(
    definition: LanguageServerDefinition,
    runtime: ToolchainRuntime,
): LanguageServerDefinition {
    return { ...definition, command: runtime.command, args: runtime.args };
}

function defaultReadFile(file: string): string | undefined {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch {
        return undefined;
    }
}

function defaultIsExecutable(candidate: string): boolean {
    try {
        fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
        return fs.statSync(candidate).isFile();
    } catch {
        return false;
    }
}
