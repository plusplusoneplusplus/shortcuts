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
import { isWslAgentFolder, wslAgentNote, wslLaunchEnv, wslMcpServers, wslTextToLinux } from '@plusplusoneplusplus/coc-native';
import { cocToolBridgeServer } from '../llm-tools/bridge-server';
import { buildCocLlmToolsMcpConfig } from '../llm-tools/mcp-config';
import { getSDKLogger } from '../logger';
import type { SendMessageOptions } from '../types';
import { ensureWslAgentCli, type WslAgentProvider } from './wsl-agent-cli';
import { LOGIN_PATH_SCRIPT, probeWslDistro, stopWslRun, wslCommand, wslFolder, wslHostPath, type WslCommand, type WslDistro } from './wsl-distro';

/** Which folders' agents run in WSL. Set by the server, which knows its sandboxes. */
let sandboxFolders: () => string[] = () => [];

/** `folders` lists the sandbox folders (UNC paths) whose agents run inside their distribution. */
export function setWslAgentFolders(folders: () => string[]): void {
    sandboxFolders = folders;
}

/** Whether a chat in `folder` has its agent inside a WSL distribution. */
export function runsInWsl(folder: string): boolean {
    return isWslAgentFolder(folder, sandboxFolders());
}

/** The MCP server fields CoC sends to a provider, whichever names the provider uses. */
type McpServer = Record<string, unknown>;

/** `server`, or for CoC's own tools over HTTP the stdio bridge to them. */
function bridgedMcpServer(server: McpServer): McpServer {
    const endpoint = cocToolBridgeServer.endpoint;
    const { url, headers, http_headers: codexHeaders, ...rest } = server;
    const authorization = ((headers ?? codexHeaders) as Record<string, string> | undefined)?.Authorization;
    if (!endpoint || url !== `${endpoint}/mcp` || !authorization?.startsWith('Bearer ')) {return server;}
    return {
        ...rest,
        ...('type' in rest ? { type: 'stdio' } : {}),
        ...buildCocLlmToolsMcpConfig({ endpoint, token: authorization.slice('Bearer '.length) }),
    };
}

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

    /** The user's Windows home folder as the distribution opens it. */
    get hostHome(): string {
        return this.toLinux(os.homedir());
    }

    /** `value` with every string that is, as a whole, a Windows path rewritten; functions and other objects are kept. */
    toLinux<T>(value: T): T {
        if (typeof value === 'string') {
            return wslTextToLinux(this.distro.name, value) as T;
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
        const note = wslAgentNote({ distro: this.distro.name, homeDir: os.homedir(), cwd: this.cwd });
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
        const bridged = Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, bridgedMcpServer(server as McpServer)]));
        const { servers: mapped, skipped } = wslMcpServers({ servers: bridged, distro: this.distro, systemRoot: process.env.SystemRoot });
        for (const name of skipped) {
            getSDKLogger().warn({ provider: this.provider, distro: this.distro.name, server: name },
                'Skipping an MCP server on this computer\'s loopback address: WSL reaches it only with mirrored networking');
        }
        return mapped as Record<string, T>;
    }

    /**
     * How to start the CLI with `args`. `env` is the environment it would get
     * on Windows: what differs from this server's own, and what configures the
     * agent, goes along.
     */
    launch(args: string[], env: NodeJS.ProcessEnv): WslCommand {
        const configDir = this.provider === 'copilot' ? undefined : path.join(os.homedir(), `.${this.provider}`);
        const passed = wslLaunchEnv({ provider: this.provider, distro: this.distro, env, serverEnv: process.env, configDir });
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
    const folder = wslFolder(workingDirectory);
    if (!folder || !runsInWsl(workingDirectory!)) {return undefined;}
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
