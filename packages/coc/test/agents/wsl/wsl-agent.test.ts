import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WslDistro } from '../../../src/agents/wsl/wsl-distro';

const mocks = vi.hoisted(() => ({ probe: vi.fn(), ensure: vi.fn(), stop: vi.fn(async () => undefined), endpoint: undefined as string | undefined }));
vi.mock('../../../src/agents/wsl/wsl-distro', async original => ({
    ...await original<object>(), probeWslDistro: mocks.probe, stopWslRun: mocks.stop,
}));
vi.mock('../../../src/agents/wsl/wsl-agent-cli', () => ({ ensureWslAgentCli: mocks.ensure }));
vi.mock('../../../src/agents/llm-tools/bridge-server', () => ({ cocToolBridgeServer: { get endpoint() { return mocks.endpoint; } } }));
vi.mock('../../../src/agents/llm-tools/mcp-config', () => ({
    buildCocLlmToolsMcpConfig: ({ endpoint, token }: { endpoint: string; token: string }) => ({
        command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\coc\\bridge.js'], env: { COC_ENDPOINT: endpoint, COC_TOKEN: token },
    }),
}));

import { prepareWslAgent, setWslAgentFolders, WslAgent } from '../../../src/agents/wsl/wsl-agent';

const UBUNTU: WslDistro = { name: 'Ubuntu', home: '/home/dev', arch: 'x64', musl: false, sharesLoopback: false };
const agent = (provider: 'claude' | 'codex' | 'copilot' = 'claude', distro = UBUNTU) => new WslAgent(provider, distro, '/home/dev/.coc/agents/cli', '/home/dev/sb/app');

beforeEach(() => {
    mocks.probe.mockReset().mockResolvedValue(UBUNTU);
    mocks.ensure.mockReset().mockResolvedValue('/home/dev/.coc/agents/cli');
    mocks.stop.mockClear();
    mocks.endpoint = undefined;
});
afterEach(() => {
    setWslAgentFolders(() => []);
    vi.unstubAllEnvs();
});

describe('prepareWslAgent', () => {
    beforeEach(() => { setWslAgentFolders(() => ['C:\\sandboxes\\one', '\\\\wsl$\\Ubuntu\\home\\dev\\sb']); });

    it('runs an agent in WSL only for a folder in a WSL sandbox', async () => {
        expect(await prepareWslAgent('claude', '\\\\wsl.localhost\\ubuntu\\home\\dev\\sb\\app')).toBeInstanceOf(WslAgent);
        for (const other of [undefined, 'C:\\sandboxes\\one', '\\\\wsl$\\Ubuntu\\home\\dev\\sb2', '\\\\wsl$\\Debian\\home\\dev\\sb', '\\\\wsl$\\Ubuntu\\home\\dev']) {
            expect(await prepareWslAgent('claude', other)).toBeUndefined();
        }
        expect(mocks.probe).toHaveBeenCalledTimes(1);
    });

    it('fails with the distribution\'s problem instead of running on Windows', async () => {
        mocks.probe.mockRejectedValue(new Error('Git is not installed'));
        await expect(prepareWslAgent('codex', '\\\\wsl$\\Ubuntu\\home\\dev\\sb')).rejects.toThrow('Git is not installed');
    });
});

describe('WslAgent paths', () => {
    it('rewrites whole Windows paths deep in plain data and leaves the rest', () => {
        const handler = () => undefined;
        const date = new Date(0);
        expect(agent().toLinux({ a: ['C:\\x\\y'], b: 'read C:\\x', c: handler, d: date, e: '\\\\wsl$\\Debian\\home', f: undefined }))
            .toEqual({ a: ['/mnt/c/x/y'], b: 'read C:\\x', c: handler, d: date, e: '\\\\wsl$\\Debian\\home', f: undefined });
    });

    it('adds a note on where it runs after the caller\'s own system message, except in text-only calls', () => {
        const noted = agent().withNote({ prompt: 'hi', systemMessage: { mode: 'append', content: 'Be brief.' } });
        expect(noted.systemMessage).toMatchObject({ mode: 'append', content: expect.stringMatching(/^Be brief\.\n\nYou are running inside the WSL distribution "Ubuntu"/) });
        const textOnly = { prompt: 'hi', textOnly: true };
        expect(agent().withNote(textOnly)).toBe(textOnly);
    });
});

describe('WslAgent MCP servers', () => {
    it('starts CoC\'s tools through the Windows bridge, which reaches this server', () => {
        mocks.endpoint = 'http://127.0.0.1:5000';
        const { coc } = agent().mcpServers({ coc: { type: 'http', url: 'http://127.0.0.1:5000/mcp', headers: { Authorization: 'Bearer tok' }, tools: ['*'] } });
        expect(coc).toEqual({
            type: 'stdio', tools: ['*'], command: '/mnt/c/Program Files/nodejs/node.exe', args: ['C:\\coc\\bridge.js'],
            env: { COC_ENDPOINT: 'http://127.0.0.1:5000', COC_TOKEN: 'tok', WSLENV: 'COC_ENDPOINT:COC_TOKEN' },
        });
    });

    it('reads the bridge sign-in under the name Codex uses', () => {
        mocks.endpoint = 'http://127.0.0.1:5000';
        const { coc } = agent('codex').mcpServers({ coc: { url: 'http://127.0.0.1:5000/mcp', http_headers: { Authorization: 'Bearer tok' } } });
        expect(coc).toMatchObject({ command: '/mnt/c/Program Files/nodejs/node.exe', env: { COC_TOKEN: 'tok' } });
        expect(coc).not.toHaveProperty('url');
    });

    it('keeps remote servers and drops a loopback one that WSL can\'t reach', () => {
        const servers = { far: { url: 'https://mcp.example.test' }, near: { url: 'http://localhost:9000/mcp' } };
        expect(agent().mcpServers(servers)).toEqual({ far: servers.far });
        expect(agent('claude', { ...UBUNTU, sharesLoopback: true }).mcpServers(servers)).toEqual(servers);
    });

    it('runs Linux commands with Linux paths, and Windows scripts through cmd.exe with their own', () => {
        vi.stubEnv('SystemRoot', 'C:\\Windows');
        expect(agent().mcpServers({
            linux: { command: 'npx', args: ['server', 'D:\\data'], cwd: 'D:\\work', env: { A: '1' } },
            script: { command: 'D:\\tools\\serve.cmd', args: ['D:\\data'] },
        })).toEqual({
            linux: { command: 'npx', args: ['server', '/mnt/d/data'], cwd: '/mnt/d/work', env: { A: '1' } },
            script: { command: '/mnt/c/Windows/System32/cmd.exe', args: ['/d', '/c', 'D:\\tools\\serve.cmd', 'D:\\data'] },
        });
    });
});

describe('WslAgent launch', () => {
    beforeEach(() => { vi.stubEnv('SystemRoot', 'C:\\Windows'); });

    it('hands over what configures the agent and what the caller added, never Windows\' own variables', () => {
        vi.stubEnv('ANTHROPIC_MODEL', 'm');
        vi.stubEnv('UNRELATED_SECRET', 'x');
        const run = agent().launch(['--print'], { ...process.env, ADDED: 'D:\\data', PATH: 'C:\\changed', 'ProgramFiles(x86)': 'C:\\x', CLAUDE_CONFIG_DIR: 'C:\\Users\\dev\\.claude' });
        const passed = run.env.WSLENV.split(':');
        expect(passed).toEqual(expect.arrayContaining(['ANTHROPIC_MODEL', 'ADDED', 'CLAUDE_CONFIG_DIR']));
        for (const name of ['UNRELATED_SECRET', 'PATH', 'ProgramFiles(x86)']) {expect(passed).not.toContain(name);}
        expect(run.env).toMatchObject({ ADDED: '/mnt/d/data', CLAUDE_CONFIG_DIR: '/mnt/c/Users/dev/.claude' });
        expect(run.args.slice(0, 5)).toEqual(['-d', 'Ubuntu', '--cd', '/home/dev/sb/app', '--exec']);
        expect(run.args.slice(-2)).toEqual(['/home/dev/.coc/agents/cli', '--print']);
    });

    it('shares Codex\'s home but keeps its databases in the distribution', () => {
        expect(agent('codex').launch([], { CODEX_HOME: 'C:\\Users\\dev\\.codex' }).env)
            .toMatchObject({ CODEX_HOME: '/mnt/c/Users/dev/.codex', CODEX_SQLITE_HOME: '/home/dev/.coc/agents/codex-state' });
    });

    it('drops a loopback proxy and refuses a loopback API address, unless WSL shares the network', () => {
        const env = { HTTPS_PROXY: 'http://127.0.0.1:8888', ANTHROPIC_BASE_URL: 'http://localhost:4000' };
        expect(agent().launch([], { HTTPS_PROXY: env.HTTPS_PROXY }).env.WSLENV.split(':')).not.toContain('HTTPS_PROXY');
        expect(() => agent().launch([], env)).toThrow(/ANTHROPIC_BASE_URL points at this computer \(localhost:4000\).*networkingMode=mirrored/);
        expect(agent('claude', { ...UBUNTU, sharesLoopback: true }).launch([], env).env).toMatchObject(env);
    });

    it('stops only a run that started', async () => {
        const idle = agent();
        await idle.stop();
        expect(mocks.stop).not.toHaveBeenCalled();
        const { runId } = idle.launch([], {});
        await idle.stop();
        expect(mocks.stop).toHaveBeenCalledWith('Ubuntu', runId);
    });
});
