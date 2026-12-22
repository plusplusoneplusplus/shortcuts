/**
 * Agents inside WSL: when a chat's folder belongs to a sandbox in a WSL
 * distribution, its provider's CLI runs there too, as Linux programs on Linux
 * files. The CoC server stays on Windows and talks to the CLI over stdio.
 *
 * Claude and Codex keep using this computer's own config folders (through
 * `/mnt/c`), so sign-ins and transcripts are shared with chats outside WSL.
 * Copilot keeps its session files in the distribution, because its shared
 * database can't be open from both sides; the server passes its sign-in along.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cocToolBridgeServer } from '../llm-tools/bridge-server';
import { buildCocLlmToolsMcpConfig } from '../llm-tools/mcp-config';
import { getSDKLogger } from '../logger';
import type { SendMessageOptions } from '../types';
import { ensureWslAgentCli, type WslAgentProvider } from './wsl-agent-cli';
import { isHostPath, LOGIN_PATH_SCRIPT, probeWslDistro, stopWslRun, wslCommand, wslFolder, wslHostPath, wslLinuxPath, type WslCommand, type WslDistro } from './wsl-distro';

/** Which folders' agents run in WSL. Set by the server, which knows its sandboxes. */
let sandboxFolders: () => string[] = () => [];

/** `folders` lists the sandbox folders (UNC paths) whose agents run inside their distribution. */
export function setWslAgentFolders(folders: () => string[]): void {
    sandboxFolders = folders;
}

function isAgentFolder(dir: string): boolean {
    const folder = wslFolder(dir);
    if (!folder) {return false;}
    return sandboxFolders().some(root => {
        const base = wslFolder(root);
        return base !== undefined && base.distro.toLowerCase() === folder.distro.toLowerCase()
            && (folder.linuxPath === base.linuxPath || folder.linuxPath.startsWith(`${base.linuxPath}/`));
    });
}

/** Variables of this server's own environment that configure an agent or its network access. */
const AGENT_ENV = /^(?:ANTHROPIC|CLAUDE|CODEX|OPENAI|AZURE_OPENAI|COPILOT|GH|GITHUB|AWS|GOOGLE|VERTEX|CLOUD_ML|DISABLE|ENABLE|MCP|BASH_\w+_TIMEOUT)(?:_|$)|^(?:HTTPS?|ALL|NO)_PROXY$|^(?:NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|MAX_THINKING_TOKENS|API_TIMEOUT_MS)$/i;
/** Variables that only make sense to Windows programs. */
const HOST_ONLY_ENV = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|SHELL|PWD|WSLENV|WSL_UTF8|NODE_OPTIONS|ELECTRON_RUN_AS_NODE|CLAUDE_CODE_GIT_BASH_PATH|COPILOT_HOME|GITHUB_(?:PATH|ENV|OUTPUT|STEP_SUMMARY|STATE|WORKSPACE))$/i;

function isLoopbackUrl(value: string): boolean {
    try {
        return ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(new URL(value).hostname);
    } catch {
        return false;
    }
}

/** The MCP server fields CoC sends to a provider, whichever names the provider uses. */
type McpServer = Record<string, unknown>;

/** One provider's CLI in one distribution. */
export class WslAgent {
    private readonly runId = crypto.randomUUID();
    private launched = false;

    constructor(
        readonly provider: WslAgentProvider,
        readonly distro: WslDistro,
        private readonly program: string,
        private readonly cwd: string,
    ) {}

    /** The folder Windows paths under the user's profile have in the distribution. */
    get hostHome(): string {
        return this.toLinux(os.homedir());
    }

    /** `value` with every string that is, as a whole, a Windows path rewritten; functions and other objects are kept. */
    toLinux<T>(value: T): T {
        if (typeof value === 'string') {
            if (!isHostPath(value)) {return value;}
            try {
                return wslLinuxPath(this.distro.name, value) as T;
            } catch {
                return value; // another distribution's file
            }
        }
        if (Array.isArray(value)) {return value.map(item => this.toLinux(item)) as T;}
        if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
            return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.toLinux(item)])) as T;
        }
        return value;
    }

    /** `options` with a note that says where the agent runs and how Windows paths in its messages map. */
    withNote(options: SendMessageOptions): SendMessageOptions {
        if (options.textOnly) {return options;}
        const note = `You are running inside the WSL distribution "${this.distro.name}" on a Windows computer. `
            + `Windows paths you are given open here as /mnt/<drive letter>/..., for example ${this.hostHome} for the user's Windows home folder. `
            + `Paths that start with \\\\wsl$\\${this.distro.name}\\ or \\\\wsl.localhost\\${this.distro.name}\\ are this distribution's own files: ${wslHostPath(this.distro.name, this.cwd)} is ${this.cwd}.`;
        const system = options.systemMessage;
        return { ...options, systemMessage: { ...system, mode: system?.mode ?? 'append', content: system?.content ? `${system.content}\n\n${note}` : note } as SendMessageOptions['systemMessage'] };
    }

    /**
     * MCP servers as the CLI in WSL can use them. CoC's own tools go through
     * the stdio bridge, a Windows program, since WSL's own network does not
     * reach this computer's loopback addresses. Windows programs keep their
     * arguments, which they read themselves.
     */
    mcpServers<T extends object>(servers: Record<string, T>): Record<string, T> {
        const out: Record<string, T> = {};
        for (const [name, server] of Object.entries(servers)) {
            const mapped = this.mcpServer(name, server as McpServer);
            if (mapped) {out[name] = mapped as T;}
        }
        return out;
    }

    private mcpServer(name: string, server: McpServer): McpServer | undefined {
        if (typeof server.url === 'string') {
            const endpoint = cocToolBridgeServer.endpoint;
            const { url, headers, http_headers: codexHeaders, ...rest } = server;
            const authorization = ((headers ?? codexHeaders) as Record<string, string> | undefined)?.Authorization;
            if (endpoint && url === `${endpoint}/mcp` && authorization?.startsWith('Bearer ')) {
                return this.mcpServer(name, {
                    ...rest,
                    ...('type' in rest ? { type: 'stdio' } : {}),
                    ...buildCocLlmToolsMcpConfig({ endpoint, token: authorization.slice('Bearer '.length) }),
                });
            }
            if (isLoopbackUrl(url as string) && !this.distro.sharesLoopback) {
                getSDKLogger().warn({ provider: this.provider, distro: this.distro.name, server: name },
                    'Skipping an MCP server on this computer\'s loopback address: WSL reaches it only with mirrored networking');
                return undefined;
            }
            return server;
        }
        const { command, args, cwd, ...rest } = server;
        const folder = typeof cwd === 'string' ? { cwd: this.toLinux(cwd) } : {};
        if (typeof command !== 'string' || !/^[A-Za-z]:[\\/]|\.(?:exe|cmd|bat)$/i.test(command)) {
            return { ...rest, command: this.toLinux(command), ...(args !== undefined ? { args: this.toLinux(args) } : {}), ...folder };
        }
        // WSL starts .exe files itself; scripts need cmd.exe.
        const script = /\.(?:cmd|bat)$/i.test(command);
        const env = server.env as Record<string, string> | undefined;
        return {
            ...rest,
            command: this.toLinux(script ? path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe') : command),
            args: [...(script ? ['/d', '/c', command] : []), ...(args as string[] | undefined ?? [])],
            ...folder,
            // Windows programs only see the variables WSLENV names.
            ...(env && Object.keys(env).length > 0 ? { env: { ...env, WSLENV: Object.keys(env).join(':') } } : {}),
        };
    }

    /**
     * How to start the CLI with `args`. `env` is the environment it would get
     * on Windows: what differs from this server's own, and what configures the
     * agent, goes along.
     */
    launch(args: string[], env: NodeJS.ProcessEnv): WslCommand {
        const passed: Record<string, string> = {};
        for (const [name, value] of Object.entries(env)) {
            if (value === undefined || !/^[A-Za-z_]\w*$/.test(name) || HOST_ONLY_ENV.test(name)) {continue;}
            if (process.env[name] === value && !AGENT_ENV.test(name)) {continue;}
            if (!this.distro.sharesLoopback && isLoopbackUrl(value)) {
                if (/_PROXY$/i.test(name)) {continue;}
                if (/_(?:BASE_URL|ENDPOINT)$/i.test(name)) {
                    throw new Error(`${name} points at this computer (${new URL(value).host}), which WSL distribution "${this.distro.name}" can't reach. Set \`networkingMode=mirrored\` under [wsl2] in %UserProfile%\\.wslconfig, run \`wsl --shutdown\`, then restart CoC.`);
                }
            }
            passed[name] = this.toLinux(value);
        }
        if (this.provider === 'claude') {
            passed.CLAUDE_CONFIG_DIR = this.toLinux(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
        } else if (this.provider === 'codex') {
            passed.CODEX_HOME = this.toLinux(env.CODEX_HOME || path.join(os.homedir(), '.codex'));
            // SQLite files can't be shared between Windows and Linux processes.
            passed.CODEX_SQLITE_HOME = `${this.distro.home}/.coc/agents/codex-state`;
        }
        this.launched = true;
        return wslCommand(this.distro.name, ['/bin/sh', '-c', LOGIN_PATH_SCRIPT, 'coc-agent', this.program, ...args], { cwd: this.cwd, env: passed, runId: this.runId });
    }

    /** End everything the CLI started, also what outlived it. Never throws. */
    async stop(): Promise<void> {
        if (this.launched) {await stopWslRun(this.distro.name, this.runId);}
    }
}

/** The agent for a chat in `workingDirectory` when that is a WSL sandbox; undefined runs the CLI on Windows. */
export async function prepareWslAgent(provider: WslAgentProvider, workingDirectory: string | undefined): Promise<WslAgent | undefined> {
    if (!workingDirectory || !isAgentFolder(workingDirectory)) {return undefined;}
    const folder = wslFolder(workingDirectory)!;
    const distro = await probeWslDistro(folder.distro);
    return new WslAgent(provider, distro, await ensureWslAgentCli(provider, distro), folder.linuxPath);
}

/** The agent for a Copilot session kept in one of the sandboxes' distributions; undefined when Windows holds it. */
export async function wslAgentForCopilotSession(sessionId: string): Promise<WslAgent | undefined> {
    const roots = new Map(sandboxFolders().flatMap(root => {
        const folder = wslFolder(root);
        return folder ? [[folder.distro, root] as const] : [];
    }));
    for (const [name] of roots) {
        const distro = await probeWslDistro(name).catch(() => undefined);
        if (distro && fs.existsSync(wslHostPath(name, `${distro.home}/.copilot/session-state/${sessionId}`))) {
            return new WslAgent('copilot', distro, await ensureWslAgentCli('copilot', distro), distro.home);
        }
    }
    return undefined;
}
