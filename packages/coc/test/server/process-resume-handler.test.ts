/**
 * Tests POST /api/chat/launch-terminal, which opens a fresh agent CLI
 * session in an interactive terminal.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequestHandler, generateDashboardHtml } from '../../src/server/index';
import type { Route } from '@plusplusoneplusplus/coc-server';
import { registerFreshChatTerminalRoutes, launchFreshChatInTerminal } from '../../src/server/processes/process-resume-handler';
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

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: options.headers,
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    resolve({
                        status: res.statusCode || 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf-8'),
                    });
                });
            }
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

describe('POST /api/chat/launch-terminal', () => {
    let server: http.Server | undefined;
    let dataDir: string;
    let baseUrl: string;

    const mockFreshLauncher = vi.fn();

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-chat-test-'));
        mockFreshLauncher.mockReset();

        const routes: Route[] = [];
        registerFreshChatTerminalRoutes(routes, mockFreshLauncher);

        const handler = createRequestHandler({
            routes,
            spaHtml: generateDashboardHtml(),
            store: undefined as any,
        });
        server = http.createServer(handler);

        await new Promise<void>((resolve, reject) => {
            server!.on('error', reject);
            server!.listen(0, 'localhost', () => resolve());
        });

        const address = server.address() as { port: number };
        baseUrl = `http://localhost:${address.port}`;
    });

    afterEach(async () => {
        if (server) {
            await new Promise<void>((resolve) => server!.close(() => resolve()));
            server = undefined;
        }
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('launches fresh chat in terminal with provided workingDirectory', async () => {
        mockFreshLauncher.mockResolvedValue({
            launched: true,
            command: "cd '/some/path' && copilot --yolo",
            terminal: 'Terminal',
        });

        const res = await request(`${baseUrl}/api/chat/launch-terminal`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ workingDirectory: '/some/path' }),
        });

        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.launched).toBe(true);
        expect(body.workingDirectory).toBe('/some/path');
        expect(body.provider).toBe('copilot');
        expect(body.terminal).toBe('Terminal');
        expect(mockFreshLauncher).toHaveBeenCalledWith({ workingDirectory: '/some/path', provider: 'copilot' });
    });

    it('passes the active codex provider to the fresh chat launcher', async () => {
        const routes: Route[] = [];
        registerFreshChatTerminalRoutes(routes, mockFreshLauncher, { getProvider: () => 'codex' });

        const codexServer = http.createServer(createRequestHandler({
            routes,
            spaHtml: generateDashboardHtml(),
            store: undefined as any,
        }));
        await new Promise<void>((resolve, reject) => {
            codexServer.on('error', reject);
            codexServer.listen(0, 'localhost', () => resolve());
        });

        try {
            const address = codexServer.address() as { port: number };
            mockFreshLauncher.mockResolvedValue({
                launched: true,
                command: "cd '/some/path' && codex --dangerously-bypass-approvals-and-sandbox",
                terminal: 'Terminal',
            });

            const res = await request(`http://localhost:${address.port}/api/chat/launch-terminal`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ workingDirectory: '/some/path' }),
            });

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.provider).toBe('codex');
            expect(mockFreshLauncher).toHaveBeenCalledWith({ workingDirectory: '/some/path', provider: 'codex' });
        } finally {
            await new Promise<void>((resolve) => codexServer.close(() => resolve()));
        }
    });

    it('awaits async provider resolution before launching fresh chat', async () => {
        const routes: Route[] = [];
        const getProvider = vi.fn(async () => 'claude' as const);
        registerFreshChatTerminalRoutes(routes, mockFreshLauncher, { getProvider });

        const claudeServer = http.createServer(createRequestHandler({
            routes,
            spaHtml: generateDashboardHtml(),
            store: undefined as any,
        }));
        await new Promise<void>((resolve, reject) => {
            claudeServer.on('error', reject);
            claudeServer.listen(0, 'localhost', () => resolve());
        });

        try {
            const address = claudeServer.address() as { port: number };
            mockFreshLauncher.mockResolvedValue({
                launched: true,
                command: "cd '/some/path' && claude --dangerously-skip-permissions",
                terminal: 'Terminal',
            });

            const res = await request(`http://localhost:${address.port}/api/chat/launch-terminal`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ workingDirectory: '/some/path' }),
            });

            expect(res.status).toBe(200);
            const body = JSON.parse(res.body);
            expect(body.provider).toBe('claude');
            expect(getProvider).toHaveBeenCalledTimes(1);
            expect(mockFreshLauncher).toHaveBeenCalledWith({ workingDirectory: '/some/path', provider: 'claude' });
        } finally {
            await new Promise<void>((resolve) => claudeServer.close(() => resolve()));
        }
    });

    it('falls back to process.cwd() when workingDirectory is missing', async () => {
        mockFreshLauncher.mockResolvedValue({
            launched: true,
            command: 'copilot --yolo',
            terminal: 'Terminal',
        });

        const res = await request(`${baseUrl}/api/chat/launch-terminal`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
        });

        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.launched).toBe(true);
        expect(mockFreshLauncher).toHaveBeenCalledWith({ workingDirectory: process.cwd(), provider: 'copilot' });
    });

    it('returns launched:false when launcher reports failure', async () => {
        mockFreshLauncher.mockResolvedValue({
            launched: false,
            command: 'copilot --yolo',
            reason: 'No GUI display detected for terminal auto-launch.',
        });

        const res = await request(`${baseUrl}/api/chat/launch-terminal`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ workingDirectory: '/tmp' }),
        });

        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.launched).toBe(false);
        expect(body.reason).toBe('No GUI display detected for terminal auto-launch.');
    });

    it('returns 500 when launcher throws', async () => {
        mockFreshLauncher.mockRejectedValue(new Error('spawn failed'));

        const res = await request(`${baseUrl}/api/chat/launch-terminal`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ workingDirectory: '/tmp' }),
        });

        expect(res.status).toBe(500);
        expect(JSON.parse(res.body).error).toContain('spawn failed');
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
