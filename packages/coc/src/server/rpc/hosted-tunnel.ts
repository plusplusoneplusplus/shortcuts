import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';

/**
 * Finds the Dev Tunnel that exposes this CoC server, so phone pairing can mint
 * connect tokens for it. Three sources, first match wins:
 *
 *   1. `desktop-devtunnel.json` in the data dir: the tunnel the desktop app hosts.
 *   2. `COC_DEVTUNNEL_ID` (and optionally `COC_DEVTUNNEL_URL`): set by
 *      `coc-serve-loop --tunnel-id`, or by hand for any other host setup.
 *   3. A `devtunnel host <id>` process running on this machine: a tunnel hosted
 *      from the CLI next to a headless `coc serve`.
 *
 * When a source names the tunnel but not its URL, `devtunnel port list <id>`
 * supplies the URL for this server's port.
 */
export interface HostedTunnel {
    tunnelId: string;
    url: string;
    source: 'desktop' | 'env' | 'process';
}

export type CliRunner = (cli: string, args: string[]) => Promise<{ ok: boolean; output: string }>;

export interface FindHostedTunnelDeps {
    dataDir: string;
    port: number;
    cli: string | undefined;
    env?: NodeJS.ProcessEnv;
    run?: CliRunner;
    /** Command lines of running processes. Default: /proc, `ps`, or CIM on Windows. */
    listProcesses?: () => Promise<string[][]>;
}

export const defaultCliRunner: CliRunner = (cli, args) => new Promise(resolve => {
    execFile(cli, args, { windowsHide: true, timeout: 30_000 }, (err, stdout, stderr) => {
        resolve({ ok: !err, output: `${stdout ?? ''}\n${stderr ?? ''}` });
    });
});

function readDesktopTunnel(dataDir: string): { tunnelId?: string; publicUrl?: string } {
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'desktop-devtunnel.json'), 'utf8')) as Record<string, unknown>;
        return {
            tunnelId: typeof parsed.tunnelId === 'string' ? parsed.tunnelId : undefined,
            publicUrl: typeof parsed.publicUrl === 'string' ? parsed.publicUrl : undefined,
        };
    } catch {
        return {};
    }
}

/** The `<code>-<port>.<cluster>.devtunnels.ms` URL for `port` in CLI output, canonical form. */
export function tunnelUrlForPort(text: string, port: number): string | undefined {
    for (const raw of text.match(/https:\/\/[^\s,"']+devtunnels\.ms[^\s,"']*/g) ?? []) {
        let url: URL;
        try { url = new URL(raw.replace(/[.;)\]]+$/, '')); } catch { continue; }
        const labels = url.hostname.toLowerCase().replace(/\.devtunnels\.ms$/, '').split('.');
        if (labels.length !== 2) {continue;}
        const labelled = /^(.+)-(\d{1,5})$/.exec(labels[0]);
        const code = labelled ? labelled[1] : labels[0];
        const urlPort = labelled ? Number(labelled[2]) : Number(url.port);
        if (urlPort === port && !code.endsWith('-inspect')) {
            return `https://${code}-${port}.${labels[1]}.devtunnels.ms`;
        }
    }
    return undefined;
}

/** `devtunnel host` options that take a value, so their value isn't read as the tunnel id. */
const HOST_VALUE_FLAGS = new Set([
    '-p', '--port-numbers', '--protocol', '-e', '--expiration', '-d', '--description', '--labels',
    '--host-header', '--origin-header', '--access-token', '--verbosity', '-v',
]);

/**
 * The tunnel id in a `devtunnel host <id> [...]` command line, or undefined for
 * any other command (including a temporary `devtunnel host -p 4000`, which has
 * no id to mint tokens for).
 */
export function hostedTunnelIdFromArgs(args: string[]): string | undefined {
    const exe = args.findIndex(a => /^devtunnel(\.exe)?$/i.test(a.replace(/^"|"$/g, '').split(/[\\/]/).pop() ?? ''));
    if (exe < 0 || args[exe + 1] !== 'host') {return undefined;}
    for (let i = exe + 2; i < args.length; i++) {
        const arg = args[i];
        if (arg.startsWith('-')) {
            if (HOST_VALUE_FLAGS.has(arg)) {i++;}
            continue;
        }
        return arg;
    }
    return undefined;
}

/** Split a Windows command line on whitespace, honoring double quotes. */
function splitCommandLine(line: string): string[] {
    return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2]);
}

export async function listProcessCommandLines(): Promise<string[][]> {
    if (process.platform === 'linux') {
        const out: string[][] = [];
        for (const pid of fs.readdirSync('/proc').filter(n => /^\d+$/.test(n))) {
            try {
                const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
                if (args.length > 0) {out.push(args);}
            } catch { /* exited or not ours */ }
        }
        return out;
    }
    const [cmd, args] = process.platform === 'win32'
        ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process -Filter "Name=\'devtunnel.exe\'" | ForEach-Object { $_.CommandLine }']]
        : ['ps', ['-ax', '-o', 'args=']];
    const output = await new Promise<string>(resolve => {
        execFile(cmd, args, { windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (_err, stdout) => resolve(stdout ?? ''));
    });
    // `ps` prints one space-joined line per process: good enough to find `devtunnel host <id>`.
    return output.split(/\r?\n/).filter(l => l.trim()).map(splitCommandLine);
}

async function urlFromCli(deps: FindHostedTunnelDeps, tunnelId: string): Promise<string | undefined> {
    if (!deps.cli) {return undefined;}
    const result = await (deps.run ?? defaultCliRunner)(deps.cli, ['port', 'list', tunnelId]);
    return result.ok ? tunnelUrlForPort(result.output, deps.port) : undefined;
}

export async function findHostedTunnel(deps: FindHostedTunnelDeps): Promise<HostedTunnel | undefined> {
    const desktop = readDesktopTunnel(deps.dataDir);
    if (desktop.tunnelId && desktop.publicUrl) {
        return { tunnelId: desktop.tunnelId, url: desktop.publicUrl, source: 'desktop' };
    }

    const env = deps.env ?? process.env;
    const envId = env.COC_DEVTUNNEL_ID?.trim();
    if (envId) {
        const url = env.COC_DEVTUNNEL_URL?.trim() || await urlFromCli(deps, envId);
        return url ? { tunnelId: envId, url, source: 'env' } : undefined;
    }

    let processes: string[][] = [];
    try { processes = await (deps.listProcesses ?? listProcessCommandLines)(); } catch { /* can't look */ }
    const ids = [...new Set(processes.map(hostedTunnelIdFromArgs).filter((id): id is string => !!id))];
    for (const tunnelId of ids) {
        const url = await urlFromCli(deps, tunnelId);
        if (url) {return { tunnelId, url, source: 'process' };}
    }
    return undefined;
}

export function findDevtunnelCli(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const name = process.platform === 'win32' ? 'devtunnel.exe' : 'devtunnel';
    const dirs = [...(env.PATH ?? '').split(path.delimiter), path.join(os.homedir(), '.coc', 'bin')];
    return dirs.map(d => d.trim() && path.join(d, name)).find(p => !!p && fs.existsSync(p)) || undefined;
}
