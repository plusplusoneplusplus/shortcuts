/**
 * Launches a fresh interactive agent CLI session in a terminal
 * (ChatService.LaunchTerminal).
 */

import { spawn, type SpawnOptions } from 'child_process';
import { translatePathForHostFilesystemAsync } from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';

export type ResumeProvider = 'copilot' | 'codex' | 'claude' | 'freehand';

export interface LaunchResumeResult {
    launched: boolean;
    command: string;
    terminal?: string;
    reason?: string;
}

/** Normalize an arbitrary value to a concrete resume provider, defaulting to copilot. */
function normalizeResumeProvider(value: unknown): ResumeProvider {
    return value === 'codex' ? 'codex'
        : value === 'claude' ? 'claude'
        : value === 'freehand' ? 'freehand'
        : 'copilot';
}

function toNonEmptyString(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function quotePosix(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

function quoteWindows(value: string): string {
    return `"${value.replace(/"/g, '""')}"`;
}

function escapeAppleScriptString(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function spawnDetached(command: string, args: string[], extraOptions?: SpawnOptions): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            detached: true,
            stdio: 'ignore',
            ...extraOptions,
        });

        let settled = false;
        const finishResolve = () => {
            if (settled) return;
            settled = true;
            child.unref();
            resolve();
        };
        const finishReject = (error: unknown) => {
            if (settled) return;
            settled = true;
            reject(error);
        };

        child.once('spawn', finishResolve);
        child.once('error', finishReject);
    });
}

async function tryLinuxTerminalLaunchers(
    posixCommand: string,
): Promise<LaunchResumeResult> {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        return {
            launched: false,
            command: posixCommand,
            reason: 'No GUI display detected for terminal auto-launch.',
        };
    }

    const linuxLaunchers: Array<{ terminal: string; command: string; args: string[] }> = [
        { terminal: 'x-terminal-emulator', command: 'x-terminal-emulator', args: ['-e', '/bin/sh', '-lc', posixCommand] },
        { terminal: 'gnome-terminal', command: 'gnome-terminal', args: ['--', '/bin/sh', '-lc', posixCommand] },
        { terminal: 'konsole', command: 'konsole', args: ['-e', '/bin/sh', '-lc', posixCommand] },
        { terminal: 'xfce4-terminal', command: 'xfce4-terminal', args: ['-e', '/bin/sh', '-lc', posixCommand] },
        { terminal: 'xterm', command: 'xterm', args: ['-e', '/bin/sh', '-lc', posixCommand] },
        { terminal: 'alacritty', command: 'alacritty', args: ['-e', '/bin/sh', '-lc', posixCommand] },
        { terminal: 'kitty', command: 'kitty', args: ['/bin/sh', '-lc', posixCommand] },
        { terminal: 'tilix', command: 'tilix', args: ['-e', '/bin/sh', '-lc', posixCommand] },
        { terminal: 'terminator', command: 'terminator', args: ['-x', '/bin/sh', '-lc', posixCommand] },
    ];

    let lastError: unknown;
    for (const launcher of linuxLaunchers) {
        try {
            await spawnDetached(launcher.command, launcher.args);
            return {
                launched: true,
                command: posixCommand,
                terminal: launcher.terminal,
            };
        } catch (error) {
            lastError = error;
        }
    }

    return {
        launched: false,
        command: posixCommand,
        reason: lastError instanceof Error
            ? `No supported terminal launcher found (${lastError.message}).`
            : 'No supported terminal launcher found.',
    };
}

export interface LaunchFreshChatInput {
    workingDirectory: string;
    provider?: ResumeProvider;
}

export type FreshChatTerminalLauncher = (input: LaunchFreshChatInput) => Promise<LaunchResumeResult>;
type MaybePromise<T> = T | Promise<T>;

function buildFreshChatCommand(
    workingDirectory: string,
    platform: NodeJS.Platform = process.platform,
    provider: ResumeProvider = 'copilot'
): string {
    let cliCommand: string;
    if (provider === 'codex') {
        cliCommand = 'codex --dangerously-bypass-approvals-and-sandbox';
    } else if (provider === 'claude') {
        cliCommand = 'claude --dangerously-skip-permissions';
    } else {
        cliCommand = 'copilot --yolo';
    }
    if (platform === 'win32') {
        return `cd /d ${quoteWindows(workingDirectory)} && ${cliCommand}`;
    }
    return `cd ${quotePosix(workingDirectory)} && ${cliCommand}`;
}

export async function launchFreshChatInTerminal(input: LaunchFreshChatInput): Promise<LaunchResumeResult> {
    const platform = process.platform;
    const provider = normalizeResumeProvider(input.provider);
    const terminalWorkingDirectory = platform === 'win32'
        ? await translatePathForHostFilesystemAsync(input.workingDirectory)
        : input.workingDirectory;
    const command = buildFreshChatCommand(terminalWorkingDirectory, platform, provider);

    if (platform === 'darwin') {
        const scriptBody = escapeAppleScriptString(command);
        await spawnDetached('osascript', [
            '-e',
            'tell application "Terminal" to activate',
            '-e',
            `tell application "Terminal" to do script "${scriptBody}"`,
        ]);
        return { launched: true, command, terminal: 'Terminal' };
    }

    if (platform === 'win32') {
        let freshCmd: string;
        if (provider === 'codex') {
            freshCmd = 'codex --dangerously-bypass-approvals-and-sandbox';
        } else if (provider === 'claude') {
            freshCmd = 'claude --dangerously-skip-permissions';
        } else {
            freshCmd = 'copilot --yolo';
        }
        const startLine = `/c start "" /D ${quoteWindows(terminalWorkingDirectory)} powershell.exe -NoExit -Command ${freshCmd}`;
        await spawnDetached('cmd.exe', [startLine], { windowsVerbatimArguments: true });
        return { launched: true, command, terminal: 'powershell' };
    }

    // Linux / Unix-like environments.
    const posixCommand = buildFreshChatCommand(input.workingDirectory, 'linux', provider);
    return tryLinuxTerminalLaunchers(posixCommand);
}

/** What ChatService.LaunchTerminal answers. */
export interface ChatTerminalLaunch {
    workingDirectory: string;
    provider: ResumeProvider;
    launched: boolean;
    terminal?: string;
    reason?: string;
    command: string;
}

/** Launches a fresh CLI session of the default provider in a terminal (ChatService.LaunchTerminal). */
export type LaunchChatTerminal = (input: { workingDirectory?: string }) => Promise<ChatTerminalLaunch>;

export function createChatTerminalLauncher(
    launcher: FreshChatTerminalLauncher = launchFreshChatInTerminal,
    options?: { getProvider?: () => MaybePromise<ResumeProvider> },
): LaunchChatTerminal {
    return async (input) => {
        const workingDirectory = toNonEmptyString(input.workingDirectory) ?? process.cwd();
        const provider = normalizeResumeProvider(await options?.getProvider?.());
        const result = await launcher({ workingDirectory, provider });
        process.stderr.write(`[Chat] launch-terminal workingDirectory=${workingDirectory} provider=${provider} launched=${result.launched}\n`);
        return { workingDirectory, provider, launched: result.launched, terminal: result.terminal, reason: result.reason, command: result.command };
    };
}

/**
 * What coc-server's LaunchTerminal (`rust/server/src/services/chat_programs.rs`)
 * asks this process for: the default agent and the folder the server runs in.
 */
export function chatTerminalFrontRegistration({ defaultAgent }: { defaultAgent: () => Promise<ResumeProvider> }): FrontRegistration {
    return {
        queries: {
            'terminal-launch': () => defaultAgent().then(
                provider => ({ known: { provider: normalizeResumeProvider(provider), folder: process.cwd() } }),
                (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
            ),
        },
    };
}
