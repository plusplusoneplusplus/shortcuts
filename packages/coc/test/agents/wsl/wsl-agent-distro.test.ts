/**
 * The agent CLIs' real Linux builds inside a real WSL distribution, started
 * from Windows and talking to a stand-in model API. Runs where COC_WSL_DISTRO
 * names a distribution (CI's wsl-sandbox-test job); it needs python3 there and
 * COC_LLM_TOOLS_BRIDGE_PATH, the compiled `bridge.js`.
 */

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ClaudeSDKService } from '../../../src/agents/claude-sdk-service';
import { CodexSDKService } from '../../../src/agents/codex-sdk-service';
import { CopilotSDKService } from '../../../src/agents/copilot-sdk-service';
import { defineTool } from '../../../src/agents/types';
import { setWslAgentFolders } from '../../../src/agents/wsl/wsl-agent';
import { probeWslDistro, runInWslOrThrow, wslCommand, wslHostPath, wslLinuxPath, type WslDistro } from '../../../src/agents/wsl/wsl-distro';

// Vitest can't run the loader's native import().
vi.mock('../../../src/agents/sdk-esm-loader', () => ({ dynamicImportModule: (name: string) => import(/* @vite-ignore */ name) }));

const DISTRO = process.env.COC_WSL_DISTRO ?? '';
const TURN_MS = 240_000;

describe.skipIf(!DISTRO)('agents in a WSL distribution', () => {
    let distro: WslDistro;
    let sandbox: string;
    let workingDirectory: string;
    let hostDir: string;
    const servers: ChildProcess[] = [];

    const inDistro = (script: string, ...args: string[]) => runInWslOrThrow(DISTRO, ['/bin/sh', '-c', script, 'test', ...args]);

    beforeAll(async () => {
        distro = await probeWslDistro(DISTRO);
        sandbox = `${distro.home}/wsl-agent-test-${process.pid}`;
        await inDistro('mkdir -p "$1/app"', sandbox);
        workingDirectory = wslHostPath(DISTRO, `${sandbox}/app`);
        hostDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-agent-')));
        setWslAgentFolders(() => [wslHostPath(DISTRO, sandbox)]);
    }, TURN_MS);

    afterEach(() => {
        for (const server of servers.splice(0)) {server.kill();}
        vi.unstubAllEnvs();
    });

    afterAll(async () => {
        setWslAgentFolders(() => []);
        await inDistro('rm -rf "$1"', sandbox);
        fs.rmSync(hostDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });

    /** The model API at an address WSL's own network reaches. */
    async function mockModel(calls: Array<{ name: string; input: unknown }> = []): Promise<{ url: string; requests: () => Promise<string> }> {
        const log = `${sandbox}/requests-${servers.length}`;
        await inDistro('cp "$1" "$2"; : > "$3"', wslLinuxPath(DISTRO, path.join(__dirname, 'mock-model.py')), `${sandbox}/mock.py`, log);
        const launch = wslCommand(DISTRO, ['python3', `${sandbox}/mock.py`, log, JSON.stringify(calls)], { cwd: '/' });
        const server = spawn(launch.command, launch.args, { env: launch.env, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
        servers.push(server);
        const port = await new Promise<string>((resolve, reject) => {
            server.stdout!.setEncoding('utf8').on('data', (text: string) => { const found = /port=(\d+)/.exec(text); if (found) {resolve(found[1]);} });
            server.on('close', code => reject(new Error(`mock model ended with ${code}`)));
        });
        const address = (await inDistro('hostname -I')).trim().split(/\s+/)[0];
        return { url: `http://${address}:${port}`, requests: () => inDistro('cat "$1"', log) };
    }

    /** Command lines in the distribution that match `pattern`. */
    const running = async (pattern: string) => (await inDistro('ps -eo args | grep -E -- "$1" || true', pattern)).trim();

    it('Claude runs commands on Linux files and calls CoC\'s tools on this computer', async () => {
        const model = await mockModel([
            { name: 'Bash', input: { command: 'uname -s; pwd; echo made > by-agent', description: 'Look around' } },
            { name: 'mcp__coc_llm_tools__host_fact', input: { question: 'who "are" $you' } },
        ]);
        vi.stubEnv('ANTHROPIC_BASE_URL', model.url);
        vi.stubEnv('ANTHROPIC_API_KEY', 'sk-test');
        vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(hostDir, 'claude'));
        const asked: unknown[] = [];
        const service = new ClaudeSDKService();
        try {
            const result = await service.sendMessage({
                prompt: 'look around', workingDirectory, mode: 'autopilot', timeoutMs: TURN_MS,
                tools: [defineTool('host_fact', {
                    description: 'A fact from the host', parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
                    handler: async (args: unknown) => { asked.push(args); return `host platform is ${process.platform}`; },
                })],
            });
            expect(result.error).toBeUndefined();
            expect(result.response).toContain('Linux');
            expect(result.response).toContain(`${sandbox}/app`);
            expect(result.response).toContain(`host platform is ${process.platform}`);
            expect(asked).toEqual([{ question: 'who "are" $you' }]);
            expect(fs.readFileSync(path.join(workingDirectory, 'by-agent'), 'utf8')).toBe('made\n');
            // The transcript is in this computer's config folder.
            expect(fs.readdirSync(path.join(hostDir, 'claude', 'projects'))).toHaveLength(1);
        } finally {
            service.dispose();
        }
    }, TURN_MS);

    it('Stop ends the agent and what it started in the distribution', async () => {
        const model = await mockModel([{ name: 'Bash', input: { command: 'setsid sleep 98765 & sleep 98764', description: 'Wait' } }]);
        vi.stubEnv('ANTHROPIC_BASE_URL', model.url);
        vi.stubEnv('ANTHROPIC_API_KEY', 'sk-test');
        vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(hostDir, 'claude'));
        const service = new ClaudeSDKService();
        try {
            const stop = new AbortController();
            const turn = service.sendMessage({ prompt: 'wait', workingDirectory, mode: 'autopilot', timeoutMs: TURN_MS, signal: stop.signal });
            await vi.waitFor(async () => expect(await running('^sleep 98765')).not.toBe(''), { timeout: 60_000, interval: 500 });
            stop.abort();
            expect((await turn).success).toBe(false);
            await vi.waitFor(async () => expect(await running('^sleep 9876')).toBe(''), { timeout: 30_000, interval: 500 });
        } finally {
            service.dispose();
        }
    }, TURN_MS);

    it('Codex works in the sandbox with this computer\'s config', async () => {
        const model = await mockModel();
        const home = path.join(hostDir, 'codex');
        fs.mkdirSync(home);
        fs.writeFileSync(path.join(home, 'config.toml'), [
            'model = "mock-model"', 'model_provider = "mock"',
            '[model_providers.mock]', 'name = "mock"', `base_url = "${model.url}/v1"`, 'wire_api = "responses"', '',
        ].join('\n'));
        vi.stubEnv('CODEX_HOME', home);
        const service = new CodexSDKService();
        try {
            const result = await service.sendMessage({ prompt: 'hello', workingDirectory, mode: 'autopilot', timeoutMs: TURN_MS });
            expect(result.error).toBeUndefined();
            expect(result.response).toContain('codex answered');
            expect(await model.requests()).toContain(`${sandbox}/app`);
            expect(fs.existsSync(path.join(home, 'sessions'))).toBe(true);
            expect(fs.readdirSync(home).filter(file => /\.sqlite/.test(file))).toEqual([]);
        } finally {
            service.dispose();
        }
    }, TURN_MS);

    it('Copilot\'s runtime starts there', async () => {
        vi.stubEnv('GH_TOKEN', 'gho_test');
        const service = new CopilotSDKService();
        const client = await service.createClient(workingDirectory);
        try {
            expect(client.wsl?.distro.name).toBe(DISTRO);
            await client.start();
            expect(await running('^[^ ]*/copilot-runtime')).not.toBe('');
        } finally {
            await client.stop();
            service.dispose();
        }
        await vi.waitFor(async () => expect(await running('^[^ ]*/copilot-runtime')).toBe(''), { timeout: 30_000, interval: 500 });
    }, TURN_MS);
});
