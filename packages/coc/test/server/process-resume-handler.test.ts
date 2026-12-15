/**
 * Tests ChatService.LaunchTerminal, which opens a fresh agent CLI session in
 * an interactive terminal, and the terminal launcher itself.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Code, createClient, createRouterTransport } from '@connectrpc/connect';
import { ChatService } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createChatTerminalLauncher, launchFreshChatInTerminal } from '../../src/server/processes/process-resume-handler';
import { registerChatService } from '../../src/server/rpc/chat-service';
import { spawn } from 'child_process';

vi.mock('@plusplusoneplusplus/coc-core/platform', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-core/platform')>();
    return {
        ...actual,
        resolveWorkspaceExecutionContextAsync: vi.fn(async (cwd?: string) => cwd && (cwd.startsWith('/home/') || cwd.startsWith(String.raw`\\wsl$`))
            ? { kind: 'wsl', distro: 'Ubuntu', linuxWorkingDirectory: '/home/tester/repo', originalWorkingDirectory: cwd }
            : actual.resolveWorkspaceExecutionContext(cwd)),
        translatePathForHostFilesystemAsync: vi.fn(async (targetPath: string) => {
            if (targetPath === '/home/tester/repo') {
                return String.raw`\\wsl$\Ubuntu\home\tester\repo`;
            }
            return actual.translatePathForHostFilesystem(targetPath);
        }),
    };
});

vi.mock('child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('child_process')>();
    return { ...actual, spawn: vi.fn(actual.spawn) };
});

describe('ChatService.LaunchTerminal', () => {
    const mockFreshLauncher = vi.fn();

    function rpc(launcher = createChatTerminalLauncher(mockFreshLauncher), registerTerminal = true) {
        return createClient(ChatService, createRouterTransport(router => {
            registerChatService(router, {
                dataDir: '/nonexistent', store: {} as ProcessStore, getLocalBaseUrl: () => 'http://127.0.0.1:1', searchWarmupMs: -1,
                ...(registerTerminal ? { chatTerminal: launcher } : {}),
            });
        }));
    }

    beforeEach(() => {
        mockFreshLauncher.mockReset();
    });

    it('launches fresh chat in terminal with provided workingDirectory', async () => {
        mockFreshLauncher.mockResolvedValue({
            launched: true,
            command: "cd '/some/path' && copilot --yolo",
            terminal: 'Terminal',
        });

        const body = await rpc().launchTerminal({ workingDirectory: '/some/path' });
        expect(body.launched).toBe(true);
        expect(body.workingDirectory).toBe('/some/path');
        expect(body.provider).toBe('copilot');
        expect(body.terminal).toBe('Terminal');
        expect(mockFreshLauncher).toHaveBeenCalledWith({ workingDirectory: '/some/path', provider: 'copilot' });
    });

    it('passes the active codex provider to the fresh chat launcher', async () => {
        mockFreshLauncher.mockResolvedValue({
            launched: true,
            command: "cd '/some/path' && codex --dangerously-bypass-approvals-and-sandbox",
            terminal: 'Terminal',
        });

        const body = await rpc(createChatTerminalLauncher(mockFreshLauncher, { getProvider: () => 'codex' })).launchTerminal({ workingDirectory: '/some/path' });
        expect(body.provider).toBe('codex');
        expect(mockFreshLauncher).toHaveBeenCalledWith({ workingDirectory: '/some/path', provider: 'codex' });
    });

    it('awaits async provider resolution before launching fresh chat', async () => {
        const getProvider = vi.fn(async () => 'claude' as const);
        mockFreshLauncher.mockResolvedValue({
            launched: true,
            command: "cd '/some/path' && claude --dangerously-skip-permissions",
            terminal: 'Terminal',
        });

        const body = await rpc(createChatTerminalLauncher(mockFreshLauncher, { getProvider })).launchTerminal({ workingDirectory: '/some/path' });
        expect(body.provider).toBe('claude');
        expect(getProvider).toHaveBeenCalledTimes(1);
        expect(mockFreshLauncher).toHaveBeenCalledWith({ workingDirectory: '/some/path', provider: 'claude' });
    });

    it('falls back to process.cwd() when workingDirectory is missing', async () => {
        mockFreshLauncher.mockResolvedValue({
            launched: true,
            command: 'copilot --yolo',
            terminal: 'Terminal',
        });

        const body = await rpc().launchTerminal({});
        expect(body.launched).toBe(true);
        expect(body.workingDirectory).toBe(process.cwd());
        expect(mockFreshLauncher).toHaveBeenCalledWith({ workingDirectory: process.cwd(), provider: 'copilot' });
    });

    it('returns launched:false when launcher reports failure', async () => {
        mockFreshLauncher.mockResolvedValue({
            launched: false,
            command: 'copilot --yolo',
            reason: 'No GUI display detected for terminal auto-launch.',
        });

        const body = await rpc().launchTerminal({ workingDirectory: '/tmp' });
        expect(body.launched).toBe(false);
        expect(body.terminal).toBe('');
        expect(body.reason).toBe('No GUI display detected for terminal auto-launch.');
    });

    it('fails when the launcher throws', async () => {
        mockFreshLauncher.mockRejectedValue(new Error('spawn failed'));
        await expect(rpc().launchTerminal({ workingDirectory: '/tmp' })).rejects.toThrow(/spawn failed/);
    });

    it('is Unimplemented on a server without a launcher', async () => {
        await expect(rpc(undefined, false).launchTerminal({})).rejects.toMatchObject({ code: Code.Unimplemented });
    });
});

describe('launchFreshChatInTerminal – Windows spawn arguments', () => {
    let originalPlatform: PropertyDescriptor | undefined;
    const spawnMock = vi.mocked(spawn);

    beforeEach(() => {
        originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

        spawnMock.mockImplementation((() => {
            const ee = new (require('events').EventEmitter)();
            ee.unref = vi.fn();
            process.nextTick(() => ee.emit('spawn'));
            return ee;
        }) as any);
    });

    afterEach(() => {
        spawnMock.mockRestore();
        if (originalPlatform) {
            Object.defineProperty(process, 'platform', originalPlatform);
        }
    });

    it('uses start /D without --resume for fresh chat', async () => {
        const result = await launchFreshChatInTerminal({
            workingDirectory: 'C:\\Users\\test\\project',
        });

        expect(result.launched).toBe(true);
        expect(result.terminal).toBe('powershell');

        expect(spawnMock).toHaveBeenCalledTimes(1);
        const [cmd, args, opts] = spawnMock.mock.calls[0];
        expect(cmd).toBe('cmd.exe');

        expect(args).toHaveLength(1);
        const startLine = (args as string[])[0];
        expect(startLine).toContain('/c start ""');
        expect(startLine).toContain('/D "C:\\Users\\test\\project"');
        expect(startLine).toContain('powershell.exe -NoExit -Command copilot --yolo');
        expect(startLine).not.toContain('--resume');

        expect((opts as any).windowsVerbatimArguments).toBe(true);
        expect((opts as any).detached).toBe(true);
    });

    it('translates Linux-style WSL working directories before launching fresh chat', async () => {
        await launchFreshChatInTerminal({
            workingDirectory: '/home/tester/repo',
        });

        const startLine = (spawnMock.mock.calls[0][1] as string[])[0];
        expect(startLine).toContain('/D "\\\\wsl$\\Ubuntu\\home\\tester\\repo"');
        expect(startLine).toContain('powershell.exe -NoExit -Command copilot --yolo');
    });

    it('does not include --resume in the spawn arguments', async () => {
        await launchFreshChatInTerminal({
            workingDirectory: 'C:\\test',
        });

        const startLine = (spawnMock.mock.calls[0][1] as string[])[0];
        expect(startLine).not.toContain('--resume');
    });

    it('launches Codex CLI when provider is codex', async () => {
        const result = await launchFreshChatInTerminal({
            workingDirectory: 'C:\\Users\\test\\project',
            provider: 'codex',
        });

        expect(result.launched).toBe(true);
        expect(result.command).toContain('codex --dangerously-bypass-approvals-and-sandbox');

        const startLine = (spawnMock.mock.calls[0][1] as string[])[0];
        expect(startLine).toContain('powershell.exe -NoExit -Command codex --dangerously-bypass-approvals-and-sandbox');
        expect(startLine).not.toContain('copilot --yolo');
    });

    it('launches Claude CLI when provider is claude', async () => {
        const result = await launchFreshChatInTerminal({
            workingDirectory: 'C:\\Users\\test\\project',
            provider: 'claude',
        });

        expect(result.launched).toBe(true);
        expect(result.command).toContain('claude --dangerously-skip-permissions');

        const startLine = (spawnMock.mock.calls[0][1] as string[])[0];
        expect(startLine).toContain('powershell.exe -NoExit -Command claude --dangerously-skip-permissions');
        expect(startLine).not.toContain('copilot --yolo');
        expect(startLine).not.toContain('codex');
    });
});
