/**
 * The agent CLIs' Linux builds, installed on demand in a WSL distribution
 * under `~/.coc/agents/<package>@<version>`. This Windows install only carries
 * the Windows builds, so the matching version is fetched from the npm registry
 * and checked against its published hash.
 */

import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { wslAgentCliPackage } from '@plusplusoneplusplus/coc-native';
import { CLAUDE_AGENT_SDK_VERSION } from '../claude-cli/query';
import { getSDKLogger } from '../logger';
import { runInWslOrThrow, wslLinuxPath, type WslDistro } from './wsl-distro';

export type WslAgentProvider = 'claude' | 'codex' | 'copilot';

const runtimeRequire = createRequire(__filename);
const INSTALL_TIMEOUT_MS = 10 * 60_000;

type CliPackage = ReturnType<typeof wslAgentCliPackage>;

function installedVersion(name: string): string {
    return (runtimeRequire(`${name}/package.json`) as { version: string }).version;
}

/** The version of this server's own CLI for `provider`, which the one in WSL has too. */
export function wslCliVersion(provider: WslAgentProvider, versionOf: (name: string) => string = installedVersion): string {
    return provider === 'claude' ? CLAUDE_AGENT_SDK_VERSION
        : versionOf(provider === 'codex' ? '@openai/codex' : `@github/copilot-sdk-${process.platform}-${process.arch}`);
}

/** The Linux package for `provider`, at the version this server's own CLI has. */
export function wslCliPackage(provider: WslAgentProvider, distro: Pick<WslDistro, 'arch' | 'musl'>, versionOf?: (name: string) => string): CliPackage {
    return wslAgentCliPackage({ provider, arch: distro.arch, musl: distro.musl, version: wslCliVersion(provider, versionOf) });
}

/** Download a package's tarball, checked against the registry's hash. */
async function download(pkg: CliPackage): Promise<Buffer> {
    const registry = (process.env.npm_config_registry || 'https://registry.npmjs.org').replace(/\/+$/, '');
    const fetchOk = async (url: string): Promise<Response> => {
        const response = await fetch(url, { signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS) });
        if (!response.ok) {throw new Error(`${url} answered ${response.status}`);}
        return response;
    };
    const meta = await (await fetchOk(`${registry}/${pkg.name.replace('/', '%2f')}/${pkg.version}`)).json() as { dist?: { tarball?: string; integrity?: string } };
    const integrity = meta.dist?.integrity?.split(/\s+/).find(entry => entry.startsWith('sha512-'));
    if (!meta.dist?.tarball || !integrity) {throw new Error('the registry gave no tarball or hash for it');}
    const tarball = Buffer.from(await (await fetchOk(meta.dist.tarball)).arrayBuffer());
    if (`sha512-${createHash('sha512').update(tarball).digest('base64')}` !== integrity) {throw new Error('the download does not match its published hash');}
    return tarball;
}

const FIND_SCRIPT = '[ -x "$1" ] && echo found; exit 0';
/** Unpack beside the final folder and rename, so a half-made install is never used; versions unused for a month go. */
const INSTALL_SCRIPT = [
    'set -e',
    'dir=$1; tgz=$2; bin=$3; prefix=$4; new="$dir.new.$$"',
    'mkdir -p "$new"; trap \'rm -rf "$new"\' EXIT',
    'tar -xzf "$tgz" -C "$new" --strip-components=1',
    'chmod +x "$new/$bin"',
    'touch "$new"',
    'rm -rf "$dir"; mv "$new" "$dir"',
    'find "${dir%/*}" -maxdepth 1 -name "$prefix@*" -mtime +30 -exec rm -rf {} + || true',
].join('\n');

const installs = new Map<string, Promise<string>>();

/** The CLI's Linux path in the distribution, installing it first when it is missing. */
export function ensureWslAgentCli(provider: WslAgentProvider, distro: WslDistro): Promise<string> {
    const pkg = wslCliPackage(provider, distro);
    const prefix = pkg.name.replace(/^@/, '').replace('/', '-');
    const dir = `${distro.home}/.coc/agents/${prefix}@${pkg.version}`;
    const key = `${distro.name}\n${dir}`;
    const known = installs.get(key);
    if (known) {return known;}
    const install = (async () => {
        const program = `${dir}/${pkg.binary}`;
        const found = await runInWslOrThrow(distro.name, ['/bin/sh', '-c', FIND_SCRIPT, 'coc-find', program]);
        if (found.includes('found')) {return program;}
        getSDKLogger().info({ provider, distro: distro.name, package: pkg.name, version: pkg.version }, 'Installing the agent CLI in WSL');
        const file = path.join(os.tmpdir(), `coc-${prefix}-${randomUUID()}.tgz`);
        try {
            await fs.promises.writeFile(file, await download(pkg));
            await runInWslOrThrow(distro.name, ['/bin/sh', '-c', INSTALL_SCRIPT, 'coc-install', dir, wslLinuxPath(distro.name, file), pkg.binary, prefix], { timeoutMs: INSTALL_TIMEOUT_MS });
        } catch (error) {
            throw new Error(`Could not install ${pkg.name} ${pkg.version} in WSL distribution "${distro.name}": ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            await fs.promises.rm(file, { force: true }).catch(() => undefined);
        }
        return program;
    })();
    installs.set(key, install);
    install.catch(() => installs.delete(key));
    return install;
}
