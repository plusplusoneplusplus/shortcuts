// Generates golden.json from the TypeScript that ran agents inside WSL, which
// `core::agent_rules` (wsl) replaced (packages/coc/src/agents/wsl at commit
// 0489d247):
//   build packages/coc there (and its deps), then on Linux
//   node generate-golden.cjs golden.json <that checkout>/packages/coc/dist/agents
// Each case is {op, args, answer} as in ../agent_rules, or {op, args, error}.
// tests/agent_rules.rs and test/agent-rules-boundary.test.ts replay it.
const fs = require('fs');
const os = require('os');
const path = require('path');

const out = path.resolve(process.argv[2]);
const agents = path.resolve(process.argv[3]);
const load = name => require(path.join(agents, name));

os.homedir = () => 'C:\\Users\\dev';
const { logger } = { logger: { warn: () => undefined } };
load('logger').getSDKLogger = () => logger;
const wslDistro = load('wsl/wsl-distro');
const { WslAgent, setWslAgentFolders, prepareWslAgent } = load('wsl/wsl-agent');
const { wslCliPackage } = load('wsl/wsl-agent-cli');

const cases = [];
function record(op, args, answer) {
    try {
        cases.push({ op, args, answer: answer() });
    } catch (error) {
        cases.push({ op, args, error: error.message });
    }
}

const ready = { home: '/home/dev', arch: 'x86_64', network: 'nat', git: '1', drives: '1', interop: '1' };
const print = (facts, eol = '\n') => Object.entries(facts).map(([key, value]) => `${key}=${value}${eol}`).join('');
for (const output of [
    print(ready), print(ready, '\r\n'), print({ ...ready, arch: 'aarch64', network: 'mirrored', musl: '1' }), print({ ...ready, arch: 'riscv64' }),
    ...Object.keys(ready).map(key => print({ ...ready, [key]: undefined }).replace(/^\w+=undefined\n/m, '')),
    print({ ...ready, home: 'relative' }), print({ ...ready, home: '' }), print({ ...ready, arch: '' }), '', '  é nothing  ', 'x'.repeat(600), `=1\nno line\n${print(ready)}home=/a=b\n`,
]) record('wsl.readProbe', { name: 'Ubuntu', output }, () => wslDistro.readWslProbe('Ubuntu', output));

const NAT = { name: 'Ubuntu', home: '/home/dev', arch: 'x64', musl: false, sharesLoopback: false };
const MIRRORED = { ...NAT, sharesLoopback: true };
const agent = (provider, distro) => new WslAgent(provider, distro, '/home/dev/cli', '/home/dev/sb/app');

for (const value of [
    'C:\\x\\y', 'c:/x/y/', 'C:\\', 'C:', 'C:x', 'read C:\\x', 'C:\\a\nb', '\\\\wsl$\\Ubuntu\\home\\a b', '//wsl.localhost/ubuntu/home', '\\\\WSL$\\Ubuntu',
    '\\\\wsl$\\Debian\\home', '\\\\server\\share', '/home/dev', '', 'D:\\é\\..\\x',
]) record('wsl.toLinux', { distro: 'Ubuntu', value }, () => agent('claude', NAT).toLinux(value));

for (const [name, cwd] of [['Ubuntu', '/home/dev/sb/app'], ['My Distro', '/']]) {
    record('wsl.note', { distro: name, homeDir: os.homedir(), cwd }, () => new WslAgent('claude', { ...NAT, name }, 'x', cwd).withNote({ prompt: '' }).systemMessage.content);
}

const servers = {
    far: { type: 'http', url: 'https://mcp.example.test/a', headers: { A: 'C:\\x' } }, near: { url: 'http://localhost:9000/mcp' }, near4: { url: 'http://127.1/mcp', type: 'sse' },
    near6: { url: 'http://[::1]:1/' }, any: { url: 'https://0.0.0.0' }, notUrl: { url: 'nope' }, emptyUrl: { url: '' }, nullUrl: { url: null, command: 'npx' },
    linux: { type: 'stdio', command: 'npx', args: ['server', 'D:\\data', 'x D:\\data', 5, { a: 'D:\\n' }], cwd: 'D:\\work', env: { A: 'C:\\e' }, tools: ['*'] }, bare: { command: '/usr/bin/x' }, nothing: {},
    exe: { command: 'C:\\Program Files\\node.exe', args: ['C:\\b.js'], cwd: 'C:\\', env: { A: '1', B: 'C:\\x' } }, exeOnPath: { command: 'node.EXE', env: {} }, drive: { command: 'd:/tools/run' },
    script: { command: 'D:\\tools\\serve.cmd', args: ['D:\\data'], env: { WSLENV: 'x', K: 'v' } }, bat: { command: 'run.Bat', timeout: 5 }, badCwd: { command: 'x', cwd: 5, args: null },
};
for (const distro of [NAT, MIRRORED]) {
    for (const systemRoot of ['D:\\Win\\', undefined]) {
        delete process.env.SystemRoot;
        if (systemRoot) process.env.SystemRoot = systemRoot;
        const skipped = [];
        logger.warn = ({ server }) => skipped.push(server);
        record('wsl.mcpServers', { servers, distro, systemRoot }, () => ({ servers: agent('claude', distro).mcpServers(servers), skipped }));
    }
}

const serverEnv = { SystemRoot: 'C:\\Windows', PATH: 'C:\\bin', ANTHROPIC_MODEL: 'm', UNRELATED: 'x', SAME: 's', HTTPS_PROXY: 'http://proxy.example.test:1', gh_token: 'g', DISABLED: 'no', 'ProgramFiles(x86)': 'C:\\x' };
const envs = [
    serverEnv,
    { ...serverEnv, ADDED: 'D:\\data', PATH: 'C:\\changed', SAME: 'changed', 'ProgramFiles(x86)': 'C:\\y', '1BAD': 'x', 'a-b': 'x', é: 'x', github_env: 'x', GITHUB_ENVX: 'x', BASH_DEFAULT_TIMEOUT_MS: '1', EMPTY: '' },
    { CLAUDE_CONFIG_DIR: 'D:\\claude', CODEX_HOME: 'D:\\codex', Z: '1' }, { Z: '1', CLAUDE_CONFIG_DIR: '', CODEX_HOME: '' }, { CODEX_SQLITE_HOME: 'x', NO_PROXY: 'localhost' },
    { HTTPS_PROXY: 'http://127.0.0.1:8888', all_proxy: 'socks5://localhost:1', OTHER: 'http://localhost:5/x' },
    { ANTHROPIC_BASE_URL: 'http://localhost:4000/v1' }, { azure_openai_endpoint: 'https://127.0.0.1:443' }, { OPENAI_BASE_URL: 'http://[::1]:80' }, { MY_BASE_URL: 'https://api.example.test' }, {},
];
const realEnv = { ...process.env };
function withServerEnv(run) {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, serverEnv);
    try { return run(); } finally {
        for (const key of Object.keys(process.env)) delete process.env[key];
        Object.assign(process.env, realEnv);
    }
}
for (const distro of [NAT, MIRRORED]) {
    for (const provider of ['claude', 'codex', 'copilot']) {
        for (const env of envs) {
            const configDir = provider === 'copilot' ? undefined : path.join(os.homedir(), `.${provider}`);
            record('wsl.launchEnv', { provider, distro, env, serverEnv, configDir }, () => withServerEnv(() => {
                // The names wsl.exe hands over, up to CoC's own mark.
                const run = agent(provider, distro).launch([], env);
                const names = run.env.WSLENV.split(':');
                return Object.fromEntries(names.slice(0, names.indexOf('COC_WSL_RUN')).map(name => [name, run.env[name]]));
            }));
        }
    }
}

for (const args of [
    { distro: 'Ubuntu', argv: ['git', 'commit', '-m', 'a "b" $c'], cwd: '/home/dev', env: { TOKEN: 's3cret', PATH: 'own' }, runId: 'run-1' },
    { distro: 'Ubuntu', argv: ['true'], cwd: '~', runId: 'run-2' },
    { distro: 'Ubuntu', argv: [], cwd: '/', env: { COC_WSL_RUN: 'old', A: '' }, runId: 'run-3' },
]) {
    for (const own of [serverEnv, { ...serverEnv, WSLENV: 'OTHER/p', WSL_UTF8: '0' }, { ...serverEnv, WSLENV: '' }]) {
        const { distro, argv, ...options } = args;
        for (const key of Object.keys(process.env)) delete process.env[key];
        Object.assign(process.env, own);
        record('wsl.command', { ...args, serverEnv: own }, () => { const { runId: _, ...run } = wslDistro.wslCommand(distro, argv, options); return run; });
    }
}
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, realEnv);

for (const provider of ['claude', 'codex', 'copilot']) {
    for (const arch of ['x64', 'arm64']) {
        for (const musl of [false, true]) {
            const pkg = wslCliPackage(provider, { arch, musl }, () => '1.2.3');
            const version = provider === 'claude' ? pkg.version : '1.2.3';
            record('wsl.cliPackage', { provider, arch, musl, version }, () => pkg);
        }
    }
}

(async () => {
    // A folder of a sandbox goes on to probe the distribution, which needs Windows.
    const roots = ['C:\\sandboxes\\one', '\\\\wsl$\\Ubuntu\\home\\dev\\sb', '\\\\wsl.localhost\\Alpine'];
    setWslAgentFolders(() => roots);
    for (const dir of [
        '\\\\wsl.localhost\\ubuntu\\home\\dev\\sb\\app', '\\\\wsl$\\Ubuntu\\home\\dev\\sb', '\\\\wsl$\\Ubuntu\\home\\dev\\sb\\', '//WSL$/Ubuntu/home/dev/sb/x', '\\\\wsl$\\Alpine\\home', '\\\\wsl$\\Alpine',
        'C:\\sandboxes\\one', '\\\\wsl$\\Ubuntu\\home\\dev\\sb2', '\\\\wsl$\\Debian\\home\\dev\\sb', '\\\\wsl$\\Ubuntu\\home\\dev', '\\\\wsl$\\Ubuntu\\HOME\\dev\\sb', '/home/dev/sb', '',
    ]) {
        const answer = await prepareWslAgent('claude', dir).then(() => false, () => true);
        cases.push({ op: 'wsl.agentFolder', args: { dir, roots }, answer });
    }
    fs.writeFileSync(out, `[\n${cases.map(c => JSON.stringify(c)).join(',\n')}\n]\n`);
    console.log(`${cases.length} cases, ${cases.filter(c => 'error' in c).length} errors`);
})();
